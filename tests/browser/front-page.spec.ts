// On the front page the theme changes the light over the ridge. The heading's first word changes at random while
// "tur." stands still (resources/views/partials/changing_words.html). Here motion is on and the clock can be stopped
// to turn the words when the test says.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { doubleLetters, lowContrast } from './accessibility';
import { databaseMissing } from './database';
import { halfway } from './motion-support';
import { watchForProblems } from './support';
import { untidyDown } from './tidy';

test.use({ reducedMotion: 'no-preference' });

const PATHS = ['/', '/nn', '/en', '/es'];
/** How long a word rests. */
const REST = 3400;

/** The two elements that take turns, the one on show, and the word that stands still. */
const turns = (page: Page) => page.locator('.say [data-words] > span');
const shown = (page: Page) => page.locator('.say [data-words] > span:not(.next, .goes)');
const still = (page: Page) => page.locator('.say > span:last-of-type');
/** An entry of the script's list without its act: three of them are `word:act`. */
const word = (entry: string) => entry.split(':')[0];
const words = async (page: Page) =>
    (await page.locator('.say [data-words]').getAttribute('data-words'))!.split('|').map(word);

/** Stops the page's clock before it opens. `random` is what `Math.random` answers: 0 takes the word shown longest ago. */
async function stopTime(page: Page, random = 0) {
    await page.addInitScript((random) => (Math.random = () => random), random);
    await page.clock.install({ time: 0 });
    await page.clock.pauseAt(1000);
}

/** Waits for the words to have come to rest: CSS moves them in real time, whatever the page's clock says. */
const settled = (page: Page) => expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);

test('it opens with its first word, and another comes after 3.4 s while "tur." and the button stand', async ({
    page,
    baseURL,
}) => {
    const problems = watchForProblems(page, baseURL!);
    await stopTime(page);
    await page.goto('/');
    await expect(shown(page)).toHaveText('God');
    // The first word has no entrance: the front page is simply there.
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);

    const button = page.getByRole('link', { name: 'Åpne kartet' });
    const places = async () => [await still(page).boundingBox(), await button.boundingBox()];
    const before = await places();

    await page.clock.runFor(REST - 1);
    await expect(shown(page)).toHaveText('God');
    await page.clock.runFor(1);
    await expect(shown(page)).toHaveText('Gå');
    await settled(page);

    await expect(shown(page)).toHaveCSS('opacity', '1');
    // The one that left waits on top, all but unseen.
    await expect(page.locator('.say .goes')).toHaveCSS('opacity', '0.001');
    await expect(still(page)).toHaveText('tur.');
    expect(await places()).toEqual(before);
    expect(problems).toEqual([]);
});

test('the old word goes first, and then the new one comes', async ({ page }) => {
    await stopTime(page);
    await page.goto('/');
    await page.clock.runFor(REST);

    /** Holds both movements `time` ms in, and says how far the old word and the new one are seen. */
    const at = (time: number) =>
        page.evaluate((time) => {
            for (const animation of document.getAnimations()) {
                animation.pause();
                animation.currentTime = time;
            }
            return ['.say .goes', '.say .comes'].map((part) =>
                Number(getComputedStyle(document.querySelector(part)!).opacity),
            );
        }, time);

    // Halfway through `--t-small` (180 ms) the old word is leaving and the new one is not there yet.
    const [leaving, waiting] = await at(90);
    expect(leaving).toBeGreaterThan(0.05);
    expect(leaving).toBeLessThan(1);
    expect(waiting).toBe(0);

    // 160 ms after that, only the new word is on its way.
    const [gone, coming] = await at(180 + 160);
    expect(gone).toBe(0.001);
    expect(coming).toBeGreaterThan(0.05);
    expect(coming).toBeLessThan(1);
});

test('three words act what they say: one walks in, one stretches out and one grows', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    // `Math.random` of 0 takes them from the front of the list: the three that act, and then a plain one.
    await stopTime(page);
    await page.goto('/');

    /**
     * Holds the entrance of the word on its way in `part` of the way through, after its wait, and says what it looks
     * like: how far it is from its place (in em), and how large it is (1 is its own size).
     */
    const entrance = (part: number) =>
        page.evaluate((part) => {
            const element = document.querySelector('.say .comes')!;
            const animation = element.getAnimations()[0];
            animation.pause();
            const { delay, duration } = animation.effect!.getComputedTiming();
            animation.currentTime = delay! + Number(duration) * part;
            const style = getComputedStyle(element);
            const em = parseFloat(style.fontSize);
            const [x, y = 0] = style.translate === 'none' ? [0] : style.translate.split(' ').map(parseFloat);
            const [width, height = width] = style.scale === 'none' ? [1] : style.scale.split(' ').map(Number);
            const text = document.createRange();
            text.selectNodeContents(element);
            return {
                word: element.textContent,
                opacity: Number(style.opacity),
                x: Number((x / em).toFixed(2)),
                y: Number((y / em).toFixed(2)),
                width,
                height,
                left: text.getBoundingClientRect().left,
                lasts: Number(duration),
            };
        }, part);
    /** The next word, at the start of its entrance and halfway through it; then it is let in. */
    const next = async () => {
        await page.clock.runFor(REST);
        const seen = { start: await entrance(0), half: await entrance(0.5) };
        await page.evaluate(() => document.getAnimations().forEach((animation) => animation.finish()));
        // At rest, every one of them is a word like any other.
        await expect(shown(page)).toHaveCSS('translate', 'none');
        await expect(shown(page)).toHaveCSS('scale', 'none');
        await expect(shown(page)).toHaveCSS('opacity', '1');
        return seen;
    };

    // In two steps from the left: it stands halfway, fully seen, between them.
    const walks = await next();
    expect(walks.start).toMatchObject({ word: 'Gå', opacity: 0, x: -0.44, y: 0, width: 1, height: 1, lasts: 640 });
    expect(walks.half).toMatchObject({ opacity: 1, x: -0.22, y: 0, width: 1, height: 1 });
    // Inside the phone's margin: where it can be seen at all, it is on the page.
    expect(walks.half.left).toBeGreaterThan(0);

    const stretches = await next();
    expect(stretches.start).toMatchObject({ word: 'Lang', opacity: 0, x: 0, width: 0.55, height: 1, lasts: 320 });
    expect(stretches.half.width).toBeGreaterThan(0.55);
    expect(stretches.half.width).toBeLessThan(1);
    expect(stretches.half.height).toBe(1);

    const grows = await next();
    expect(grows.start).toMatchObject({ word: 'Liten', opacity: 0, x: 0, width: 0.3, height: 0.3, lasts: 320 });
    expect(grows.half.width).toBeGreaterThan(0.3);
    expect(grows.half.width).toBeLessThan(1);
    expect(grows.half.height).toBe(grows.half.width);

    // A plain word rises into place, as before.
    const plain = await next();
    expect(plain.start).toMatchObject({ word: 'Lag', opacity: 0, x: 0, y: 0.25, width: 1, height: 1, lasts: 320 });
});

test('no word twice in a row, and none comes back soon, through forty changes', async ({ page }) => {
    // The newest of the words that may be picked: the one most likely to come again.
    await stopTime(page, 0.999999);
    await page.goto('/');
    const half = (await words(page)).length >> 1;

    const seen = [await shown(page).textContent()];
    for (let change = 0; change < 40; change++) {
        await page.clock.runFor(REST);
        seen.push(await shown(page).textContent());
    }

    expect(seen.filter((word, at) => word === seen[at - 1])).toEqual([]);
    for (let at = 0; at + half < seen.length; at++) {
        const run = seen.slice(at, at + half + 1);
        expect(new Set(run).size, run.join(' ')).toBe(run.length);
    }
});

test('it waits while the tab is hidden', async ({ page }) => {
    await stopTime(page);
    await page.goto('/');
    // Headless Chromium never hides a page, so the document is told to say it is.
    await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }));
    await page.clock.runFor(10 * REST);
    await expect(shown(page)).toHaveText('God');
    await expect(turns(page).last()).toHaveClass('next');

    await page.evaluate(() => delete (document as { hidden?: boolean }).hidden);
    await page.clock.runFor(REST);
    await expect(shown(page)).toHaveText('Gå');
});

// What moves by itself for more than five seconds must have a way to stop it (WCAG 2.2.2).
test('a button beside the heading stops the words for good, and lets them change again', async ({ page }) => {
    await stopTime(page);
    await page.goto('/');
    const stop = page.getByRole('button', { name: 'Stopp ordene' });
    const go = page.getByRole('button', { name: 'La ordene skifte' });
    const place = (await stop.boundingBox())!;
    expect(Math.min(place.width, place.height)).toBeGreaterThanOrEqual(44);
    await page.clock.runFor(REST);
    await expect(shown(page)).toHaveText('Gå');
    await settled(page);

    await stop.press('Enter');
    await expect(go).toBeFocused();
    expect(await go.boundingBox()).toEqual(place);
    await page.clock.runFor(10 * REST);
    await expect(shown(page)).toHaveText('Gå');

    // The choice is kept on the device, and holds in the next language too.
    await page.reload();
    await page.clock.runFor(10 * REST);
    await expect(shown(page)).toHaveText('God');
    await page.locator('.lang summary').click();
    await page.locator('.lang a[hreflang="en"]').click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await page.clock.runFor(10 * REST);
    await expect(shown(page)).toHaveText('Enjoy your');

    await page.getByRole('button', { name: 'Let the words change' }).click();
    await expect(page.getByRole('button', { name: 'Stop the words' })).toBeVisible();
    await page.clock.runFor(REST);
    await expect(shown(page)).not.toHaveText('Enjoy your');
    await page.reload();
    await page.clock.runFor(REST);
    await expect(shown(page)).not.toHaveText('Enjoy your');
});

test('with reduced motion it stands still', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await stopTime(page);
    await page.goto('/');
    await page.clock.runFor(10 * REST);

    await expect(turns(page)).toHaveText(['God', 'God']);
    await expect(turns(page).first()).not.toHaveAttribute('class');
    await expect(turns(page).last()).toHaveClass('next');
    // Nothing changes, so there is nothing to stop.
    await expect(page.locator('.hold')).toBeHidden();
});

test('reduced motion switched on while the page is open stops the words, and off again they go on', async ({
    page,
}) => {
    await stopTime(page);
    await page.goto('/');
    await page.clock.runFor(REST);
    await expect(shown(page)).toHaveText('Gå');

    /** Changes the preference and waits until the page has been told: WebKit does that with its next frame. */
    const prefer = async (reducedMotion: 'reduce' | 'no-preference') => {
        await page.evaluate(() => {
            const told = new Promise((resolve) =>
                matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', resolve, { once: true }),
            );
            Object.assign(window, { told });
        });
        await page.emulateMedia({ reducedMotion });
        await page.evaluate(() => (window as unknown as { told: Promise<unknown> }).told);
    };

    await prefer('reduce');
    await page.clock.runFor(10 * REST);
    await expect(shown(page)).toHaveText('Gå');

    await prefer('no-preference');
    await page.clock.runFor(REST);
    await expect(shown(page)).not.toHaveText('Gå');
});

test('without scripts it says "God tur." and stands still', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, reducedMotion: 'no-preference', baseURL });
    const page = await context.newPage();
    await page.goto('/');

    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Turkart for Norge – finn og del turer');
    await expect(turns(page)).toHaveText(['God', 'God']);
    await expect(turns(page).first()).toHaveCSS('opacity', '1');
    await expect(turns(page).last()).toHaveCSS('opacity', '0.001');
    await expect(still(page)).toHaveText('tur.');
    await expect(page.locator('.hold')).toBeHidden();
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
    await context.close();
});

// The Spanish sign-in link and footer are the longest, and can reach beyond the viewport when the heading does not.
for (const width of [320, 390]) {
    test(`the Spanish front page fits at ${width} px with 200% text`, async ({ page }) => {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.setViewportSize({ width, height: 700 });
        await page.goto('/es');
        await page.addStyleTag({ content: 'html { font-size: 200% }' });
        await page.evaluate(() => document.fonts.ready);
        expect(await untidyDown(page)).toEqual([]);
    });
}

for (const [width, textSize] of [
    [320, '100%'],
    [390, '200%'],
] as const) {
    test(`every word fits at ${width} px with the text at ${textSize}, in every language`, async ({ page }) => {
        await page.setViewportSize({ width, height: 700 });
        await stopTime(page);

        for (const path of PATHS) {
            await page.goto(path);
            await page.addStyleTag({ content: `html { font-size: ${textSize} }` });
            const all = await words(page);

            // In the list's own order: the page opens with the last of it, and every change takes the first.
            for (const word of [all.at(-1)!, ...all.slice(0, -1)]) {
                await expect(shown(page)).toHaveText(word);
                // Measured at rest: on its way in, a word that stretches or grows is smaller than it will be.
                await page.evaluate(() => document.getAnimations().forEach((animation) => animation.finish()));
                const over = await shown(page).evaluate((element) => {
                    const text = document.createRange();
                    text.selectNodeContents(element);
                    // Judge each changing word against the space inside the page margins.
                    const room = element.closest('main')!.getBoundingClientRect().right;
                    return {
                        beyond: Math.max(0, text.getBoundingClientRect().right - room),
                        lines: text.getClientRects().length,
                    };
                });
                expect(over, `${path} "${word}"`).toEqual({ beyond: 0, lines: 1 });
                await page.clock.runFor(REST);
            }
        }
    });
}

test('the button keeps clear of the words above it in a low window, in every language', async ({ page }) => {
    for (const path of PATHS) {
        await page.goto(path);
        await page.evaluate(() => document.fonts.ready);
        for (const [width, height] of [
            [320, 256],
            [320, 400],
            [320, 480],
            [568, 320],
            [640, 400],
        ] as const) {
            await page.setViewportSize({ width, height });
            const words = (await page.locator('.quiet-main > p').boundingBox())!;
            const button = (await page.locator('.quiet-main .btn').boundingBox())!;
            expect(button.y - words.y - words.height, `${path} ${width}x${height}`).toBeGreaterThanOrEqual(15.9);
        }
    }
});

// Words get a ground of their own from the system there, icons do not: on the photograph they could not be seen.
test('where the system sets the colours, the photograph goes', async ({ page }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    for (const path of ['/', '/logg-inn', '/tilgjengelighet']) {
        await page.goto(path);
        await expect(page.locator('main')).toBeVisible();
        for (const layer of await page.locator('.ridge, .sun').all()) await expect(layer).toBeHidden();
    }
});

/**
 * The lowest contrast between the text of `part` and any pixel behind it, as drawn: the photograph under its veils.
 * `lowContrast` reads CSS colours, so what it judges a word against is the page's own ground. Each line is judged by
 * itself: the picture beyond the end of a short one is behind no letter.
 */
async function overPicture(page: Page, part: Locator) {
    const { ink, seen, clip, lines } = await part.evaluate((element) => {
        const text = document.createRange();
        text.selectNodeContents(element);
        const { x, y, width, height } = text.getBoundingClientRect();
        // How much of its colour a part keeps that is drawn paler than the text.
        const seen = Number(getComputedStyle(element.closest('button') ?? element).opacity);
        const lines = [...text.getClientRects()]
            .filter((line) => line.width > 0 && line.height > 0)
            .map((line) => [line.x - x, line.y - y, line.width, line.height]);
        return {
            ink: getComputedStyle(element).color,
            seen,
            clip: { x: x + scrollX, y: y + scrollY, width, height },
            lines,
        };
    });
    const hidden = await page.addStyleTag({ content: '.quiet-main, .quiet-head, .quiet-foot { visibility: hidden }' });
    // The whole page: with large letters a part can be taller than the window.
    const ground = (await page.screenshot({ clip, fullPage: true })).toString('base64');
    await hidden.evaluate((style) => (style as Element).remove());

    return page.evaluate(
        async ({ ground, ink, seen, lines }) => {
            const image = new Image();
            image.src = `data:image/png;base64,${ground}`;
            await image.decode();
            const canvas = document.createElement('canvas');
            canvas.width = image.width;
            canvas.height = image.height;
            const context = canvas.getContext('2d')!;
            context.drawImage(image, 0, 0);
            const behind = lines.map(([x, y, width, height]) => context.getImageData(x!, y!, width!, height!).data);

            const lin = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
            const lum = (r: number, g: number, b: number) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
            // Footer ink is a color-mix. Let the browser convert it and ordinary rgb() to the same scale.
            context.fillStyle = ink;
            context.fillRect(0, 0, 1, 1);
            const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
            let lowest = Infinity;
            for (const pixels of behind) {
                for (let at = 0; at < pixels.length; at += 4) {
                    const [red, green, blue] = [pixels[at]!, pixels[at + 1]!, pixels[at + 2]!];
                    const under = lum(red, green, blue);
                    const over = (colour: number, ground: number) => colour * seen + ground * (1 - seen);
                    const text = lum(over(r!, red), over(g!, green), over(b!, blue));
                    lowest = Math.min(lowest, (Math.max(text, under) + 0.05) / (Math.min(text, under) + 0.05));
                }
            }
            return lowest;
        },
        { ground, ink, seen, lines },
    );
}

test('the words of the way in keep clear of the bright sky, also with letters twice the size', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('turlink-theme', 'dark'));
    for (const large of [false, true]) {
        if (large) await doubleLetters(page);
        for (const [width, height] of [
            [740, 360],
            [844, 390],
            [1024, 768],
            [1280, 800],
        ]) {
            await page.setViewportSize({ width: width!, height: height! });
            for (const path of ['/glemt-passord', '/es/glemt-passord']) {
                await page.goto(path);
                await page.evaluate(() => document.fonts.ready);
                const where = `${path} ${width}x${height}${large ? ', large' : ''}`;
                expect(await overPicture(page, page.locator('.quiet-main h1')), where).toBeGreaterThanOrEqual(3);
                const link = await overPicture(page, page.locator('.quiet-head .quiet-link'));
                expect(link, `${where}, log in`).toBeGreaterThanOrEqual(large ? 3 : 4.5);
            }
        }
    }
});

/** Read the colours actually painted, including the mountain mark and the cutout inside it. */
async function foreground(page: Page) {
    return page.evaluate(() => {
        const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
        return {
            heading: style('.say, .answers h1').color,
            paragraph: style('.quiet-main p').color,
            wordmark: style('.brand').color,
            mountain: style('.brand path').fill,
            cutout: style('.brand path:nth-child(2)').fill,
            login: style('.quiet-link.when-guest').color,
            link: style('.quiet-foot nav a, .onward').color,
            language: style('.lang summary').color,
            buttonText: style('.btn.big').color,
            button: style('.btn.big').backgroundColor,
        };
    });
}

/** Sample a strip clear of all text, including the solid band above the photo on a phone. */
async function edges(page: Page) {
    const height = page.viewportSize()!.height;
    const strip = await page.screenshot({ clip: { x: 2, y: 0, width: 1, height } });
    return page.evaluate(async (png) => {
        const image = new Image();
        image.src = 'data:image/png;base64,' + png;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.height = image.height;
        const context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0);
        return [2, Math.floor(image.height / 2), image.height - 3].map(
            (y) => context.getImageData(0, y, 1, 1).data[1]!,
        );
    }, strip.toString('base64'));
}

for (const [path, width] of [
    ['/', 390],
    ['/', 1440],
] as const) {
    test(`${path} text, logo and edges fade with the photograph at ${width} px`, async ({ page }) => {
        await stopTime(page);
        await page.setViewportSize({ width, height: 844 });
        await page.goto(path);
        const dark = await edges(page);
        const first = await foreground(page);
        const ready = page.waitForResponse((response) => response.url().includes('ridge-daylight'));
        await page.locator('[data-theme-switch]').click();
        await ready;
        await halfway(page);
        await page.evaluate(() => window.scrollTo(0, 0));
        const during = await edges(page);
        const daylight = Number(await page.locator('.daylight').evaluate((layer) => getComputedStyle(layer).opacity));
        expect(daylight).toBeGreaterThan(0.5);
        expect(daylight).toBeLessThan(1);
        const middle = await foreground(page);
        // Sample both sides of the old halfway switch. No part should jump straight to its final colour.
        await page.evaluate(() => document.getAnimations().forEach((a) => (a.currentTime = 600)));
        const early = await foreground(page);
        await page.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
        const last = await foreground(page);
        for (const part of Object.keys(first) as (keyof typeof first)[]) {
            const samples = [first, early, middle, last].map((frame) => frame[part]);
            expect(new Set(samples).size, [part, ...samples].join(' → ')).toBe(4);
        }
        for (const frame of [early, middle]) {
            // The wordmark and sign-in link must stay in step with the heading.
            expect(frame.wordmark).toBe(frame.heading);
            expect(frame.login).toBe(frame.heading);
        }
        const light = await edges(page);
        // Allow a few levels of rounding when the compositor blends the two layers.
        for (const [index, channel] of during.entries()) {
            const expected = dark[index]! * (1 - daylight) + light[index]! * daylight;
            expect(Math.abs(channel - expected), ['sky', 'side', 'footer'][index]).toBeLessThan(5);
        }
    });
}

test('the sun sets over a fixed ridge in 2.4 seconds and a second press reverses the fade', async ({ page }) => {
    await stopTime(page);
    await page.emulateMedia({ colorScheme: 'light' });
    const photos: string[] = [];
    page.on('request', (request) => {
        if (request.url().endsWith('.webp')) photos.push(new URL(request.url()).pathname);
    });
    await page.goto('/');
    const toggle = page.locator('[data-theme-switch]');
    const light = () =>
        page.evaluate(() => {
            const day = getComputedStyle(document.querySelector('.daylight')!);
            const sun = getComputedStyle(document.querySelector('.sun')!, '::before');
            return { daylight: Number(day.opacity), height: parseFloat(sun.translate.split(' ')[1]!) };
        });
    const start = await light();
    const lettering = await foreground(page);
    expect(start.daylight).toBe(1);
    expect(photos).toEqual(['/images/ridge-daylight.webp']);
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);

    await toggle.click();
    await halfway(page);
    const setting = await light();
    const fading = await foreground(page);
    expect(fading.heading).not.toBe(lettering.heading);
    expect(setting.daylight).toBeGreaterThan(0);
    expect(setting.daylight).toBeLessThan(1);
    expect(setting.height).toBeGreaterThan(start.height);
    expect(await page.evaluate(() => document.getAnimations().map((a) => a.effect!.getTiming().duration))).toContain(
        2400,
    );

    await toggle.click();
    await halfway(page);
    const rising = await light();
    const returning = await foreground(page);
    expect(returning.heading).not.toBe(fading.heading);
    expect(returning.heading).not.toBe(lettering.heading);
    expect(rising.daylight).toBeGreaterThan(setting.daylight);
    expect(rising.daylight).toBeLessThan(1);
    expect(rising.height).toBeLessThan(setting.height);
    await page.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
    expect(await light()).toEqual(start);
    expect(await foreground(page)).toEqual(lettering);
    expect(photos).toEqual(['/images/ridge-daylight.webp', '/images/ridge-sunset.webp']);
});

test('reduced motion switches the photograph at once in both directions', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/');
    for (const opacity of ['1', '0']) {
        await page.locator('[data-theme-switch]').click();
        const day = await page.locator('.daylight').evaluate((layer) => getComputedStyle(layer).opacity);
        expect(day).toBe(opacity);
        expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
    }
});

test('the map button leaves the hiker in view on a short phone and on its side', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/');
    const button = page.locator('.front .btn.big');
    const photo = await page.locator('.sunset').evaluate((element) => {
        const style = getComputedStyle(element, '::before');
        return { top: parseFloat(style.top), height: parseFloat(style.height) };
    });
    // The strip fills the available height. The boots are 66% down the frame in both photographs.
    expect((await button.boundingBox())!.y).toBeGreaterThan(photo.top + 0.66 * photo.height);

    await page.setViewportSize({ width: 568, height: 320 });
    const box = (await button.boundingBox())!;
    // Here the whole width is visible and the hiker stands just beyond the three-quarter mark.
    expect(box.x + box.width).toBeLessThan(568 * 0.75);
});

test('the front page leaves the ridge clear of contour lines', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.ridge.sunset')).toBeVisible();
    await expect(page.locator('.page-contours, #heart')).toHaveCount(0);
    await expect(page.locator('.btn.big')).toHaveAttribute('href', '/kart/');
});

for (const width of [390, 1440]) {
    test(`About and both Tech Stack views fade the heart behind the text without a photo at ${width} px`, async ({
        page,
    }) => {
        const photos: string[] = [];
        page.on('request', (request) => {
            if (request.url().endsWith('.webp')) photos.push(new URL(request.url()).pathname);
        });
        await page.setViewportSize({ width, height: 844 });
        for (const path of ['/om', '/teknologi', '/teknologi?locked']) {
            await page.goto(path);
            await page.evaluate(() => document.fonts.ready);
            const drawing = page.locator('.page-contours[aria-hidden="true"]');
            await expect(drawing).toHaveCSS('mask-image', /linear-gradient/);
            await expect(drawing.locator('#rings')).toBeVisible();
            const heart = drawing.locator('#heart');
            await expect(heart).toHaveCSS('opacity', '0.4');
            const rect = (await heart.boundingBox())!;
            const main = (await page.locator('h1').boundingBox())!;
            expect(rect.x > main.x + main.width || rect.y + rect.height < main.y, path).toBe(true);
            expect(rect.x, path).toBeGreaterThan(0);
            expect(rect.x + rect.width, path).toBeLessThan(width);
            const dark = await heart.evaluate((el) => getComputedStyle(el).stroke);
            await page.locator('[data-theme-switch]').click();
            await halfway(page);
            const middle = await heart.evaluate((el) => getComputedStyle(el).stroke);
            await page.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
            const light = await heart.evaluate((el) => getComputedStyle(el).stroke);
            expect(new Set([dark, middle, light]).size, path).toBe(3);
        }
        expect(photos).toEqual([]);
    });
}

test('the Spanish release heading fits between the margins at 200% text', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/es/oppdateringer');
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
    await page.evaluate(() => document.fonts.ready);
    const heading = page.locator('main h1');
    expect(await heading.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
});

// Test the longest introduction and the longest word where they reach furthest across the backdrop.
for (const theme of ['dark', 'light'] as const) {
    test(`the front page keeps the Spanish intro legible over the ridge in ${theme}`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
        for (const [width, height, size] of [
            [320, 568, 100],
            [320, 568, 140],
            [320, 568, 175],
            [390, 844, 200],
        ] as const) {
            await page.setViewportSize({ width, height });
            await page.goto('/es');
            await page.evaluate((size) => (document.documentElement.style.fontSize = size + '%'), size);
            await page.evaluate(() => document.fonts.ready);
            expect
                .soft(await overPicture(page, page.locator('.quiet-main p')), `${width}px at ${size}% intro`)
                .toBeGreaterThanOrEqual(4.5);
        }
    });

    // The veils follow the words. Fixed to the window they fell short where it is low, and where the letters are large.
    test(`the front page can be read in low windows and with 200% text in ${theme}`, async ({ page }) => {
        test.slow();
        await page.emulateMedia({ colorScheme: theme });
        await stopTime(page);
        for (const [path, width, height, size] of [
            ['/', 700, 500, 100],
            ['/es', 320, 256, 100],
            ['/es', 320, 256, 200],
            ['/es', 768, 1024, 200],
            ['/', 844, 390, 200],
            ['/es', 920, 560, 200],
            ['/es', 1280, 800, 200],
        ] as const) {
            await page.setViewportSize({ width, height });
            await page.goto(path, { waitUntil: 'networkidle' });
            await page.evaluate((size) => (document.documentElement.style.fontSize = size + '%'), size);
            await page.evaluate(() => document.fonts.ready);
            const parts = [
                ...(await page.locator('.quiet-main > p, .quiet-foot nav a:not(.github)').all()),
                page.locator('.hold svg'),
                page.locator('.github svg'),
            ];
            for (const part of parts) {
                const text = (await part.textContent())!.trim();
                // Drawings, and letters this large, need 3:1 (WCAG 1.4.3 and 1.4.11).
                expect
                    .soft(await overPicture(page, part), `${path} ${width}x${height} at ${size}%: ${text || 'icon'}`)
                    .toBeGreaterThanOrEqual(text && size === 100 ? 4.5 : 3);
            }
        }
    });

    // The account screens stand on the same photograph. On a wide screen the sunset shone through beside the form.
    test(`what stands around the account forms can be read on wide screens in ${theme}`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: theme });
        for (const [width, height] of [
            [1024, 768],
            [1280, 800],
            [1920, 1080],
        ] as const) {
            await page.setViewportSize({ width, height });
            for (const path of ['/logg-inn', '/es/opprett-konto', '/glemt-passord']) {
                await page.goto(path, { waitUntil: 'networkidle' });
                await page.evaluate(() => document.fonts.ready);
                // A refusal stands under the button. Put one there as the forms draw it, without sending anything.
                await page.locator('form .btn.big').evaluate((button) => {
                    const refusal = document.createElement('p');
                    refusal.className = 'field-error';
                    refusal.textContent = 'Feil e-post eller passord.';
                    button.after(refusal);
                });
                // The line of `.enter-forgot` is as tall as its target and touches the button. Its link is judged.
                const parts = await page
                    .locator('.quiet-main :is(a:not(.btn), p:not(.enter-forgot, .sr-only)):visible')
                    .all();
                expect(parts.length, path).toBeGreaterThan(1);
                for (const part of parts) {
                    const text = (await part.textContent())!.trim();
                    expect
                        .soft(await overPicture(page, part), `${path} ${width} px: ${text}`)
                        .toBeGreaterThanOrEqual(4.5);
                }
            }
        }
    });

    test(`the first footer link clears the ridge at 200% text in ${theme}`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/es');
        await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
        await page.evaluate(() => document.fonts.ready);
        expect(await overPicture(page, page.locator('.quiet-foot nav a').first())).toBeGreaterThanOrEqual(4.5);
    });

    test(`About's introduction and login link can be read over the heart contours in ${theme}`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: theme });
        for (const width of [320, 390, 1100, 1728]) {
            await page.setViewportSize({ width, height: 844 });
            await page.goto('/es/om', { waitUntil: 'networkidle' });
            for (const selector of ['.answers h1 + p', '.quiet-link.when-guest']) {
                expect(await overPicture(page, page.locator(selector)), `${width} ${selector}`).toBeGreaterThanOrEqual(
                    4.5,
                );
            }
        }
    });

    for (const [width, height] of [
        [390, 844],
        [1440, 900],
    ] as const) {
        test(`the longest word and the login link can be read in every language, ${theme}, ${width} px`, async ({
            page,
        }) => {
            await page.setViewportSize({ width, height });
            await page.emulateMedia({ reducedMotion: 'reduce' });
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);

            for (const path of PATHS) {
                await page.goto(path, { waitUntil: 'networkidle' });
                await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
                const longest = (await words(page)).sort((a, b) => b.length - a.length)[0]!;
                const first = turns(page).first();
                await first.evaluate((element, text) => (element.textContent = text), longest);

                // Both lines are large text: 3:1 (WCAG 1.4.3).
                for (const part of [first, still(page)]) {
                    expect(await overPicture(page, part), `${path} "${longest}"`).toBeGreaterThanOrEqual(3);
                }
                // The smaller link sits against the sky, out of reach of the heading's gradient.
                expect(await overPicture(page, page.locator('.quiet-link.when-guest')), path).toBeGreaterThanOrEqual(
                    4.5,
                );
                // The helper passes over what is hidden from screen readers, as both lines are: show them to it.
                await page.locator('.say [aria-hidden]').evaluateAll((all) => {
                    for (const element of all) element.removeAttribute('aria-hidden');
                });
                expect(await lowContrast(page, '.say'), path).toEqual([]);
            }
        });
    }
}

// A dead link has the same heart and type as a closed walk, even with scripting disabled.
test('a dead share link shows the heart and way home without scripts', async ({ browser, baseURL }) => {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    const page = await browser.newPage({ baseURL, javaScriptEnabled: false });
    await page.goto(`/t/${'B'.repeat(22)}`);
    for (const [width, height] of [
        [320, 568],
        [740, 360],
        [768, 1024],
        [1920, 1080],
    ] as const) {
        await page.setViewportSize({ width, height });
        await expect(page.locator('#shared-unavailable #heart')).toBeInViewport({ ratio: 1 });
        await expect(page.locator('main .btn')).toBeInViewport({ ratio: 1 });
        expect(await untidyDown(page)).toEqual([]);
    }
    await page.close();
});

// Chrome times the "largest paint" of a page, and on a wide screen the heading is the largest thing there is: a long word
// that arrives half a minute in must not count as a new one.
test('no word becomes a new largest paint after the load', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'the largest paint is what Chrome measures');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => {
        const paints: string[] = [];
        Object.assign(window, { paints });
        new PerformanceObserver((list) => {
            for (const entry of list.getEntries() as (PerformanceEntry & { element?: Element; size: number })[])
                paints.push(`${entry.element?.textContent ?? entry.entryType}: ${entry.size} px²`);
        }).observe({ type: 'largest-contentful-paint', buffered: true });
    });
    // The longest words first: `Math.random` of 0 takes them from the front of the list.
    await page.route('/', async (route) => {
        const response = await route.fetch();
        const body = (await response.text()).replace(
            /data-words="([^"]*)"/,
            (_, list: string) =>
                `data-words="${list
                    .split('|')
                    .sort((a, b) => word(b).length - word(a).length)
                    .join('|')}"`,
        );
        await route.fulfill({ response, body });
    });
    await stopTime(page);
    await page.goto('/', { waitUntil: 'networkidle' });
    await page.evaluate(() => document.fonts.ready);
    const paints = () => page.evaluate(() => (window as unknown as { paints: string[] }).paints.slice());
    // A moment of real time, for the browser to draw and to report what it drew.
    const drawn = () => page.waitForTimeout(100);
    await drawn();
    const loaded = await paints();
    expect(loaded.length, 'the browser reports the largest paint').toBeGreaterThan(0);

    for (let change = (await words(page)).length; change > 0; change--) {
        await page.clock.runFor(REST);
        await settled(page);
        await drawn();
    }
    expect(await paints()).toEqual(loaded);
});
