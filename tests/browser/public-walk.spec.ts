// A visitor needs neither an account nor a real link. Only the public snapshot is a fixture, so the map, its
// controls and the sheet still have to share the actual browser viewport while it changes size.
import { expect, test, type Page } from '@playwright/test';
import type { Snapshot, XY } from '../../resources/js/trips/public-walk';
import { axeViolations, judge, lowContrast } from './accessibility';
import { HERE, through } from './outings-support';
import { START } from './trips-support';
import { stubImagery } from './support';

const link = '/en/live#' + 'q'.repeat(22);
// Preserve the bearings and distances, translated into the small archive that the browser tests serve.
const onTiles = (corners: XY[]) =>
    through(corners).map(([x, y]): XY => [x - HERE.longitude + START.lon, y - HERE.latitude + START.lat]);
const walked = onTiles([
    [-220, -260],
    [-70, -90],
    [-110, -30],
    [0, 0],
]);
const planned = onTiles([
    [0, 0],
    [220, 160],
    [410, 130],
    [635, 270],
]);
const stats = { distance: 440, moving: 225, duration: 260, up: 33, down: 4, speed: 1.6, height: 983 };

function snapshot(): Snapshot {
    const now = Date.now();
    return {
        version: 1,
        reset: true,
        replace_last: false,
        name: 'Test walker',
        public_viewers: 7,
        server_ms: now,
        valid_until_ms: now + 15000,
        position: { ...START, t: now - 12000 },
        public_route: [planned],
        chunks: [
            {
                path: { segments: [walked], join: false },
                stats,
                graphs: [
                    [
                        [0, 956, 1.1],
                        [140, 982, 1.8],
                        [280, 978, 1.1],
                        [440, 983, 1.6],
                    ],
                ],
            },
        ],
    };
}

/** Canvas sizing is asynchronous. Inspect the final geometry, including the controls above the map. */
async function fits(page: Page) {
    await expect
        .poll(() =>
            page.locator('.walk-map').evaluate((map) => {
                const faults = [];
                const canvas = map.querySelector('canvas')!;
                const header = document.querySelector('.toolbar')!.getBoundingClientRect();
                const bounds = map.getBoundingClientRect();
                if (
                    document.documentElement.scrollWidth > innerWidth ||
                    document.documentElement.scrollHeight > innerHeight
                )
                    faults.push('page overflow');
                if (
                    header.height > 80 ||
                    bounds.top < header.bottom - 1 ||
                    bounds.width < innerWidth / 2 ||
                    bounds.height < (innerHeight - header.height) / 2
                )
                    faults.push('header or sheet crowds out the map');
                if (
                    Math.abs(canvas.clientWidth - bounds.width) > 1 ||
                    Math.abs(canvas.clientHeight - bounds.height) > 1
                )
                    faults.push('canvas kept the previous size');
                for (const element of document.querySelectorAll(
                    '.toolbar button, .toolbar summary, .walk-watchers, .walk-tools, #walk-details',
                )) {
                    const box = element.getBoundingClientRect();
                    if (box.left < -1 || box.top < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1)
                        faults.push(element.className);
                }
                return faults;
            }),
        )
        .toEqual([]);
}

async function pictures(page: Page, state: string) {
    if (!process.env.TURLINK_SHOTS) return;
    for (const colorScheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme });
        await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
        await page.waitForLoadState('networkidle');
        await page.screenshot({ path: `target/live-${state}-${colorScheme}.png` });
    }
}

test('the visitor map resizes from desktop to phone, in both orientations and with details folded', async ({
    page,
    baseURL,
}) => {
    test.setTimeout(90000);
    const { imagery, foreign } = await stubImagery(page, baseURL!, false);
    await page.route('**/api/public-walk**', (route) => route.fulfill({ json: snapshot() }));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(link);
    await expect(page.getByTestId('walk-viewers')).toContainText('7');
    await expect(page.locator('.walk-map .maplibregl-marker')).toBeVisible();
    const toggle = page.getByTestId('walk-toggle');
    const sheet = page.locator('#walk-details');
    for (const [width, height, letters] of [
        [1440, 900, 100],
        [427, 952, 100],
        [320, 568, 100],
        [360, 740, 100],
        [390, 844, 100],
        [1280, 800, 100],
        [1920, 1080, 100],
        [390, 844, 200],
        [740, 360, 100],
        [820, 1180, 100],
        [1180, 820, 100],
    ] as const) {
        await page.setViewportSize({ width, height });
        await page.evaluate((size) => (document.documentElement.style.fontSize = size + '%'), letters);
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        await expect(sheet).toBeVisible();
        await fits(page);
        await pictures(page, `${width}-${letters}-open`);
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        await expect(sheet).toBeHidden();
        await fits(page);
        await expect
            .poll(() =>
                page.locator('.walk-map').evaluate((map) => {
                    const box = map.getBoundingClientRect();
                    return Math.abs(box.width - innerWidth) < 1 && Math.abs(box.bottom - innerHeight) < 1;
                }),
            )
            .toBe(true);
        await pictures(page, `${width}-${letters}-folded`);
        await toggle.click();
        await expect(sheet).toBeVisible();
    }
    expect([...imagery, ...foreign]).toEqual([]);
});

test('layers, framing, live viewer counts and the walker’s changing choices on a phone', async ({ page, baseURL }) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!, false);
    const viewers: string[] = [];
    const state: Partial<Snapshot> = {};
    let gone = false;
    await page.clock.install();
    await page.setViewportSize({ width: 427, height: 952 });
    await page.route('**/api/public-walk**', (route) => {
        viewers.push(route.request().headers()['x-live-viewer'] ?? '');
        if (gone) return route.fulfill({ status: 404 });
        return route.fulfill({ json: { ...snapshot(), ...state } });
    });
    await page.goto(link);
    const marker = page.locator('.walk-map .maplibregl-marker');
    await expect(marker).toBeVisible();
    const id = (name: string) => page.getByTestId('walk-' + name);
    const offset = () =>
        marker.evaluate((pin) => {
            const box = pin.getBoundingClientRect();
            const map = pin.closest('.walk-map')!.getBoundingClientRect();
            return Math.abs(box.x + box.width / 2 - (map.x + map.width / 2));
        });
    // The planned route extends east of the walker. Its fit must leave the marker west of centre.
    await expect.poll(offset).toBeGreaterThan(15);
    const initial = await offset();
    await id('zoom-out').click();
    await expect.poll(offset).toBeLessThan(initial * 0.75);
    await id('zoom-in').click();
    await expect.poll(offset).toBeGreaterThan(initial * 0.9);
    await id('follow').click();
    await expect(id('follow')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(offset).toBeLessThan(2);
    await id('fit').click();
    await expect(id('follow')).toHaveAttribute('aria-pressed', 'false');
    await id('layers').click();
    await expect(id('planned-route')).toBeChecked();
    await expect(id('layers')).toHaveAttribute('aria-expanded', 'true');
    await pictures(page, '427-layers');
    for (const layer of ['huts', 'peaks', 'contours', 'planned-route']) {
        const button = id(layer);
        await button.click();
        await expect(button).toHaveAttribute('aria-checked', String(layer === 'contours'));
    }
    await expect.poll(offset).toBeGreaterThan(initial);
    await page.keyboard.press('Escape');
    await expect(id('layers')).toBeFocused();
    await expect(page.getByRole('switch')).toHaveCount(0);
    await id('full').click();
    await expect(page.locator('.walk-map.expanded')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.walk-map.expanded')).toHaveCount(0);
    await id('layers').click();
    await id('planned-route').click();
    await expect(id('planned-route')).toBeChecked();
    await expect.poll(offset).toBeGreaterThan(initial * 0.9);
    await expect(page.locator('.walk-layers')).toHaveCSS('transition-duration', '0s');

    // A delta has no plan. Only a reset without one removes a previously shared route.
    Object.assign(state, { version: 2, reset: false, public_route: undefined, public_viewers: 8, chunks: [] });
    await page.clock.fastForward(5100);
    await expect(id('viewers')).toContainText('8');
    await expect(id('planned-route')).toBeChecked();
    Object.assign(state, { version: 3, reset: true, public_viewers: 9, chunks: snapshot().chunks });
    await page.clock.fastForward(5100);
    await expect(id('viewers')).toContainText('9');
    await expect(id('planned-route')).toHaveCount(0);
    await expect(id('peaks')).toBeVisible();
    await id('toggle').click();
    await expect(page.locator('#walk-details')).toBeHidden();
    Object.assign(state, { version: 4, chunks: [{ stats }], position: undefined });
    await page.clock.fastForward(5100);
    await expect(page.locator('.walk-map')).toHaveCount(0);
    await expect(id('toggle')).toHaveCount(0);
    await expect(page.locator('.walk-stats')).toContainText('Distance');
    gone = true;
    await page.clock.fastForward(5100);
    await expect(page.getByRole('heading', { name: 'No longer available' })).toBeVisible();
    await expect(id('viewers')).toHaveCount(0);
    await expect(page.locator('.walk-stats')).toHaveCount(0);
    expect(viewers[0]).toBeTruthy();
    expect(new Set(viewers).size).toBe(1);
    expect([...imagery, ...foreign]).toEqual([]);
});

test('folding details eases out and can be interrupted without replacing the map', async ({ page, baseURL }) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!, false);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.setViewportSize({ width: 427, height: 952 });
    await page.route('**/api/public-walk**', (route) => route.fulfill({ json: snapshot() }));
    await page.goto(link);
    const toggle = page.getByTestId('walk-toggle');
    const sheet = page.locator('#walk-details');
    const canvas = await page.locator('.walk-map canvas').elementHandle();
    const transitions = await sheet.evaluateHandle(async (panel) => {
        await Promise.allSettled(panel.getAnimations().map((animation) => animation.finished));
        const names: string[] = [];
        panel.addEventListener('transitionrun', (event) => {
            if (event.target === panel) names.push((event as TransitionEvent).propertyName);
        });
        return names;
    });
    await toggle.click();
    await expect(sheet).toBeHidden();
    expect(await transitions.jsonValue()).toEqual(expect.arrayContaining(['opacity', 'translate']));
    await toggle.click();
    await expect(sheet).toBeVisible();
    await sheet.evaluate((panel) => Promise.allSettled(panel.getAnimations().map((animation) => animation.finished)));
    // Reopen during the exit. A stale transition completion must not hide the reopened panel.
    await toggle.evaluate((button: HTMLButtonElement) => {
        const panel = document.getElementById('walk-details')!;
        panel.addEventListener('transitionrun', () => button.click(), { once: true });
        button.click();
    });
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(sheet).not.toHaveAttribute('inert');
    await expect(toggle).toBeFocused();
    await fits(page);
    await expect(sheet).toBeVisible();
    expect(await canvas!.evaluate((element) => element.isConnected)).toBe(true);
    expect([...imagery, ...foreign]).toEqual([]);
});

test('one identity and a quiet live status give way to a fixed time only for an old position', async ({
    page,
    baseURL,
}) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!, false);
    await page.clock.install({ time: new Date('2026-01-01T12:00:00Z') });
    await page.clock.pauseAt(new Date('2026-01-01T12:00:02Z'));
    let fresh = false;
    await page.route('**/api/public-walk**', (route) => {
        const data = snapshot();
        // A phone that reads and sends every few seconds is a walk that goes on: only after 45 s is a position old.
        data.position!.t = data.server_ms - 42_000;
        if (fresh) {
            data.name = undefined;
            data.position!.t = data.server_ms;
        }
        return route.fulfill({ json: { ...data, username: 'walker' } });
    });
    await page.goto(link);
    const heading = page.locator('.walk-heading');
    const status = heading.getByRole('status');
    await expect(heading.locator('h1')).toHaveText('Test walker');
    await expect(heading).not.toContainText('@walker', { useInnerText: true });
    await expect(heading).not.toContainText('Last position');
    await expect(status).toHaveText('Live walk');
    const initial = await heading.innerText();
    await page.clock.runFor(2100);
    expect(await heading.innerText()).toBe(initial);
    // The first fix was 42 seconds old. No second-by-second announcement after it expires either.
    await page.clock.runFor(1000);
    await expect(status).toHaveText(/Last position at .*\d:\d\d/);
    await expect(status).not.toHaveClass(/active/);
    const delayed = await status.innerText();
    await page.clock.runFor(1200);
    expect(await status.innerText()).toBe(delayed);
    fresh = true;
    await page.clock.runFor(1000);
    await expect(heading.locator('h1')).toHaveText('@walker');
    await expect(heading).not.toContainText('Test walker');
    await expect(status).toHaveText('Live walk');
    expect([...imagery, ...foreign]).toEqual([]);
});

test('a local clock keeps the same readings mounted between polls and stops on expiry', async ({ page }) => {
    let reads = 0;
    let stalled = false;
    await page.clock.install({ time: new Date('2026-01-01T12:00:00Z') });
    await page.clock.pauseAt(new Date('2026-01-01T12:00:02Z'));
    await page.route('**/api/public-walk**', (route) => {
        reads++;
        if (stalled) return route.abort();
        const changed = reads === 2;
        return route.fulfill({
            json: {
                ...snapshot(),
                public_route: undefined,
                position: undefined,
                version: Math.min(reads, 2),
                reset: reads === 1,
                replace_last: changed,
                chunks:
                    reads > 2
                        ? []
                        : [{ stats: { ...stats, distance: changed ? 447 : 440, duration: changed ? 265 : 260 } }],
            },
        });
    });
    await page.goto(link);
    const duration = page.locator('.walk-stats dd').nth(1);
    await expect(duration).toHaveText('04:20');
    const value = await page
        .locator('.walk-stats dd')
        .first()
        .evaluateHandle((node) => node.firstChild!);
    await page.clock.runFor(2050);
    await expect(duration).toHaveText('04:22', { timeout: 1000 });
    expect(reads).toBe(1);
    await page.clock.runFor(3100);
    await expect(page.locator('.walk-stats dd').first()).toHaveText('447 m');
    expect(await value.evaluate((node) => node.isConnected)).toBe(true);
    await expect(duration).toHaveText('04:25');
    await page.clock.runFor(5100);
    await expect.poll(() => reads).toBe(3);
    await page.clock.runFor(1100);
    const frozen = await duration.textContent();
    await page.clock.runFor(2000);
    expect(await duration.textContent()).toBe(frozen);
    stalled = true;
    await page.clock.runFor(15200);
    await expect(page.locator('.walk-stats')).toHaveCount(0);
});

test('small curves beside the readings open full graphs, a location opens only on request', async ({
    page,
    baseURL,
}) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!, false);
    await page.setViewportSize({ width: 427, height: 952 });
    await page.addInitScript(() => {
        window.open = (...args) => {
            Object.assign(window, { opened: args });
            return null;
        };
    });
    await page.route('**/api/public-walk**', (route) => route.fulfill({ json: snapshot() }));
    await page.goto(link);
    await expect(page.getByTestId('walk-viewers')).toBeVisible();
    for (const kind of ['height', 'speed']) {
        const button = page.getByTestId('walk-chart-' + kind);
        await expect(button).toBeInViewport({ ratio: 1, timeout: 1500 });
        await button.click();
        await expect(page.getByRole('dialog').locator('figure svg path')).toBeVisible();
        await pictures(page, '427-' + kind);
        await page.keyboard.press('Escape');
        await expect(button).toBeFocused();
    }
    const opened = () => page.evaluate(() => Reflect.get(window, 'opened'));
    expect(await opened()).toBeUndefined();
    await page.getByTestId('walk-google').click();
    expect(await opened()).toEqual([
        'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(START.lat + ',' + START.lon),
        '_blank',
        'noopener,noreferrer',
    ]);
    expect([...imagery, ...foreign]).toEqual([]);
});

test('the walk, its layers, a graph, the password and the end of the link are judged as every page is', async ({
    page,
    baseURL,
}) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!, false);
    let status = 200;
    await page.route('**/api/public-walk**', (route) =>
        status === 200 ? route.fulfill({ json: snapshot() }) : route.fulfill({ status, json: {} }),
    );
    await page.goto(link);
    await expect(page.locator('.walk-map canvas')).toBeVisible();
    await expect(page.getByTestId('walk-viewers')).toBeVisible();
    await judge(page, 'the walk');
    await page.getByTestId('walk-chart-height').click();
    // Its one control is the button that closes it, so there is no ring of stops to go round.
    await expect(page.locator('dialog[open]').getByRole('button')).toBeFocused();
    expect(await lowContrast(page, 'dialog[open]')).toEqual([]);
    expect(await axeViolations(page, 'dialog[open]')).toEqual([]);
    await page.keyboard.press('Escape');

    // The lowest window there is, 1280 x 1024 at 400 %: a whole row of the layers, over the details where the map has no room.
    await page.setViewportSize({ width: 320, height: 256 });
    await page.getByTestId('walk-layers').click();
    const menu = page.locator('#walk-layers-menu');
    await expect(menu).toBeInViewport({ ratio: 1 });
    expect((await menu.boundingBox())!.height).toBeGreaterThan(88);
    const last = menu.getByRole('switch').last();
    await last.focus();
    await expect(last).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1280, height: 720 });

    // The link ends while somebody stands on the map's tools: the heading that takes their place has the focus.
    await page.getByTestId('walk-fit').focus();
    status = 404;
    const ended = page.getByRole('heading', { name: 'No longer available' });
    await expect(ended).toBeVisible({ timeout: 10_000 });
    await expect(ended).toBeFocused();
    await expect(page.locator('main > [role="status"]')).toHaveText('This link is no longer shared');
    await judge(page, 'a link that has ended');
    status = 401;
    await page.reload();
    await expect(page.getByLabel('Walk password')).toBeVisible();
    await judge(page, 'the password');
    expect([...imagery, ...foreign]).toEqual([]);
});

test('whoever cannot drag moves the map with single presses, by buttons fetched only when they are asked for', async ({
    page,
    baseURL,
}) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!, false);
    const fetched: string[] = [];
    page.on('request', (request) => {
        if (/MapPad/.test(request.url())) fetched.push(request.url());
    });
    await page.route('**/api/public-walk**', (route) => route.fulfill({ json: snapshot() }));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(link);
    const dot = page.locator('.walk-map .maplibregl-marker');
    await expect(dot).toBeVisible();
    await page.getByTestId('walk-follow').click();
    expect(fetched).toEqual([]);
    await page.getByTestId('walk-layers').click();
    await page.getByTestId('walk-pad').click();
    const pad = page.getByTestId('map-pad');
    await expect(pad).toBeVisible();
    await expect(page.getByTestId('walk-layers')).toBeFocused();
    const left = async () => (await dot.boundingBox())!.x;
    const before = await left();
    await pad.getByRole('button', { name: 'Move right', exact: true }).click();
    await expect.poll(left).toBeLessThan(before - 50);
    await expect(page.getByTestId('walk-follow')).toHaveAttribute('aria-pressed', 'false');
    await judge(page, 'the buttons that move the map');

    // The device remembers them. They are whole and over none of the map's other controls, in full screen on the lowest map.
    await page.reload();
    for (const [width, height] of [
        [390, 844],
        [320, 568],
        [740, 360],
        [1280, 800],
        [320, 256],
    ] as const) {
        await page.setViewportSize({ width, height });
        if (height === 256) {
            await expect(pad).toBeHidden();
            await page.getByTestId('walk-full').click();
        }
        await expect(pad).toBeInViewport({ ratio: 1 });
        await expect
            .poll(() =>
                pad.evaluate((one) => {
                    const a = one.getBoundingClientRect();
                    return [...document.querySelectorAll('.walk-tools, .walk-credits, .maplibregl-ctrl-attrib')]
                        .filter((other) => other.getBoundingClientRect().height > 0)
                        .filter((other) => {
                            const b = other.getBoundingClientRect();
                            return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
                        })
                        .map((other) => other.className);
                }),
            )
            .toEqual([]);
    }
    expect([...imagery, ...foreign]).toEqual([]);
});

test('a protected link asks for the walk password before it loads the map and forgets access on reload', async ({
    page,
    baseURL,
}) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!, false);
    const code = 'A'.repeat(22);
    const token = 'B'.repeat(64);
    let closed = false;
    let tries = 0;
    await page.route('**/api/public-walk**', async (route) => {
        const req = route.request();
        const headers = await req.allHeaders();
        expect(headers.authorization).toBe('Bearer ' + code);
        expect(headers.cookie).toBeUndefined();
        if (req.method() === 'POST') {
            expect(new URL(req.url()).pathname).toBe('/api/public-walk/unlock');
            expect(headers['x-live-access']).toBeUndefined();
            tries++;
            if (closed) return route.fulfill({ status: 404 });
            if (req.postDataJSON().password !== 'synthetic passphrase') return route.fulfill({ status: 401 });
            return route.fulfill({ json: { access_token: token } });
        }
        if (headers['x-live-access'] !== token) return route.fulfill({ status: 401 });
        return route.fulfill({ json: snapshot() });
    });
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/en/w#' + code);
    const field = page.getByLabel('Walk password');
    await expect(field).toBeVisible();
    await expect(field).toHaveAttribute('type', 'password');
    await expect(page.locator('.walk-map')).toHaveCount(0);
    await expect(page.getByTestId('walk-viewers')).toHaveCount(0);
    await field.fill('incorrect phrase');
    await field.press('Enter');
    await expect(page.getByRole('alert')).toContainText('Incorrect password');
    await expect(field).toHaveValue('');
    await pictures(page, 'locked');
    await field.fill('synthetic passphrase');
    await page.getByRole('button', { name: 'Open walk' }).click();
    await expect(page.locator('.walk-map')).toBeVisible();
    await expect(page.getByTestId('walk-viewers')).toContainText('7');
    await page.reload();
    await expect(field).toBeVisible();
    await expect(field).toHaveValue('');
    closed = true;
    await field.fill('synthetic passphrase');
    await field.press('Enter');
    await expect(page.getByRole('heading', { name: 'No longer available' })).toBeVisible();
    expect(tries).toBe(3);
    expect([...imagery, ...foreign]).toEqual([]);
});

test('invalid links stay local and statistics-only walks never load the map', async ({ page, baseURL }) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!, false);
    const mapRequests: string[] = [];
    const decoration: string[] = [];
    let reads = 0;
    page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (/PublicWalkMap|maplibre|\/tiles\//i.test(path)) mapRequests.push(path);
        if (/contour-(heart|message)-/.test(path)) decoration.push(path);
    });
    await page.route('**/api/public-walk**', (route) => {
        reads++;
        return route.fulfill({
            json: { ...snapshot(), position: undefined, public_route: undefined, chunks: [{ stats }] },
        });
    });
    await page.goto('/en/live#invalid');
    await expect(page.getByRole('heading', { name: 'No longer available' })).toBeVisible();
    await expect(page.locator('.walk-note p')).toHaveText('This link is no longer shared');
    const rings = page.locator('.walk-contours[aria-hidden="true"] use');
    await expect(rings.first()).toBeAttached();
    for (const [width, height] of [
        [427, 952],
        [320, 568],
        [740, 350],
        [1366, 768],
    ]) {
        await page.setViewportSize({ width: width!, height: height! });
        await expect(rings.last()).toBeInViewport({ ratio: 1 });
        // The outer lines continue past the bottom edge, even on a tall phone.
        expect(await rings.first().evaluate((line) => line.getBoundingClientRect().bottom >= innerHeight)).toBe(true);
        await expect(page.locator('.walk-contours')).toHaveCSS('mask-image', /linear-gradient/);
        const map = page.getByRole('link', { name: 'Open the map' });
        await expect(map).toBeInViewport({ ratio: 1 });
        await expect(map).toHaveAttribute('href', '/en/kart/');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    expect(reads).toBe(0);
    expect(decoration).toHaveLength(2);
    decoration.length = 0;
    await page.goto(link);
    await expect(rings).toHaveCount(0);
    await expect(page.locator('.walk-stats')).toContainText('Distance');
    await expect(page.getByTestId('walk-toggle')).toHaveCount(0);
    await expect(page.getByTestId('walk-google')).toHaveCount(0);
    await expect(page.locator('.walk-map')).toHaveCount(0);
    expect([...mapRequests, ...imagery, ...foreign, ...decoration]).toEqual([]);
});

test('a viewer chooses Satellite explicitly and keeps the same walk, camera and layer choices', async ({
    page,
    baseURL,
}) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!, false);
    await page.addInitScript(() => localStorage.setItem('turlink-record', JSON.stringify({ layer: 'satellite' })));
    let styles = 0;
    page.on('request', (request) => {
        if (new URL(request.url()).pathname === '/map/satellite.json') styles++;
    });
    await page.route('**/api/public-walk**', (route) => route.fulfill({ json: snapshot() }));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(link);
    const id = (name: string) => page.getByTestId('walk-' + name);
    const marker = page.locator('.walk-map .maplibregl-marker');
    await expect(marker).toBeVisible();
    const canvas = await page.locator('.walk-map canvas').elementHandle();
    await id('follow').click();
    await id('layers').click();
    await id('peaks').click();
    await expect(id('layer-outdoor')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('map-satellite-notice')).toContainText('Esri');
    const details = page.getByTestId('map-satellite-notice').getByRole('link');
    await expect(details).toHaveAttribute('href', '/en/personvern#satellite');
    const opened = page.waitForEvent('popup');
    await details.click();
    const privacy = await opened;
    await expect(privacy).toHaveURL('/en/personvern#satellite');
    await expect(privacy.locator('#satellite')).toBeInViewport();
    expect(await privacy.evaluate(() => window.opener === null && document.referrer === '')).toBe(true);
    await privacy.close();
    await expect(page.getByTestId('map-satellite-notice')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('turlink-esri-v1'))).toBeNull();
    await pictures(page, 'satellite-layers');
    await id('layers').click();
    expect(styles).toBe(0);
    expect(imagery).toEqual([]);
    await id('layers').click();
    await id('layer-satellite').click();
    await expect.poll(() => imagery.length).toBeGreaterThan(0);
    await expect(id('credits-box')).toContainText('Esri');
    await expect(id('credits-box').locator('.maplibregl-ctrl-attrib')).toHaveCSS(
        'background-color',
        'rgba(0, 0, 0, 0)',
    );
    await expect(id('follow')).toHaveAttribute('aria-pressed', 'true');
    await expect(marker).toBeVisible();
    await pictures(page, 'satellite-credits');
    await id('credits-ok').click();
    await expect(id('credits-button')).toContainText('Esri');
    await id('layers').click();
    await expect(id('peaks')).not.toBeChecked();
    await expect(id('planned-route')).toBeChecked();
    await expect(id('layer-satellite')).toHaveAttribute('aria-pressed', 'true');
    await id('layer-outdoor').click();
    await expect(id('credits-button')).not.toContainText('Esri');
    expect(await page.evaluate(() => localStorage.getItem('turlink-esri-v1'))).toBeNull();
    expect(await canvas!.evaluate((element) => element.isConnected)).toBe(true);
    await id('layers').click();
    await expect(id('layer-outdoor')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('map-satellite-notice')).toBeVisible();
    expect(styles).toBe(1);
    expect(foreign).toEqual([]);
});

test('a withdrawn permission beats a late Satellite style in the visitor map', async ({ page, baseURL }) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!);
    await page.route('**/api/public-walk**', (route) => route.fulfill({ json: snapshot() }));
    const delayed = Promise.withResolvers<void>();
    await page.route('**/map/satellite.json', async (route) => {
        await delayed.promise;
        await route.continue();
    });
    await page.goto(link);
    await expect(page.locator('.walk-map .maplibregl-marker')).toBeVisible();
    const request = page.waitForRequest('**/map/satellite.json');
    await page.getByTestId('walk-layers').click();
    await page.getByTestId('walk-layer-satellite').click();
    await request;
    await page.evaluate(() => {
        localStorage.removeItem('turlink-esri-v1');
        window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-esri-v1' }));
    });
    const response = page.waitForResponse('**/map/satellite.json');
    delayed.resolve();
    await response;
    await page.getByTestId('walk-layers').click();
    await expect(page.getByTestId('walk-layer-outdoor')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('walk-credits-button')).not.toContainText('Esri');
    expect(imagery).toEqual([]);
    expect(foreign).toEqual([]);
});

test('choosing the current language cancels a pending switch', async ({ page, baseURL }) => {
    await stubImagery(page, baseURL!, false);
    const release = Promise.withResolvers<void>();
    await page.route('**/es/w', async (route) => {
        await release.promise;
        await route.continue();
    });
    await page.route('**/api/public-walk**', (route) => route.fulfill({ status: 404 }));
    const address = '/en/w#' + 'q'.repeat(22);
    await page.goto(address);
    const toggle = page.locator('.lang > summary');
    const request = page.waitForRequest('**/es/w');
    await toggle.click();
    await page.locator('.lang a[hreflang="es"]').click();
    await request;
    const finished = page.evaluate(
        () =>
            new Promise<void>((resolve) =>
                document.addEventListener('inertia:finish', () => resolve(), { once: true }),
            ),
    );
    try {
        await toggle.click();
        await page.locator('.lang a[hreflang="en"]').click();
    } finally {
        release.resolve();
    }
    await finished;
    await expect(page).toHaveURL(address);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(toggle).toHaveAccessibleName('Language: English');
});

test('a flag next to the theme switches language without losing the walk', async ({ page, baseURL }) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!, false);
    await page.route('**/api/public-walk**', (route) =>
        route.fulfill({ json: { ...snapshot(), public_viewers: 1000 } }),
    );
    const card = '/w/' + 'p'.repeat(24);
    const code = '#' + 'a'.repeat(22);
    await page.setViewportSize({ width: 427, height: 952 });
    await page.goto('/en' + card + code);
    const toggle = page.locator('.toolbar .lang > summary');
    await expect(toggle).toHaveAccessibleName('Language: English', { timeout: 1600 });
    await expect(page.locator('.walk-sheet .languages')).toHaveCount(0);
    await expect(page.locator('.toolbar .lang + .theme-control')).toBeVisible();
    const links = page.locator('.lang a');
    const current = page.locator('.lang [aria-current="page"]');
    const flag = () => toggle.evaluate((node) => getComputedStyle(node, '::before').backgroundImage);
    const english = await flag();
    expect(english).not.toBe('none');
    await toggle.click();
    await expect(links).toHaveText(['Norsk bokmål', 'Nynorsk', 'English', 'Español']);
    await expect(current).toHaveText('English');
    const flags = await links.evaluateAll((nodes) =>
        nodes.map((node) => getComputedStyle(node, '::before').backgroundImage),
    );
    expect(new Set(flags).size).toBe(3);
    expect(flags[0]).toBe(flags[1]);
    expect(flags[2]).toBe(english);
    expect(flags).not.toContain('none');
    await pictures(page, 'languages-427');
    await page.keyboard.press('Tab');
    await expect(links.first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(toggle).toBeFocused();
    await expect(links.first()).toBeHidden();
    await toggle.click();
    await page.locator('.walk-identity').click();
    await expect(links.first()).toBeHidden();
    const canvas = await page.locator('.walk-map canvas').elementHandle();
    await page.getByTestId('walk-toggle').click();
    await expect(page.getByTestId('walk-google')).toBeHidden();
    const entries = await page.evaluate(() => history.length);
    await toggle.click();
    await links.last().click();
    await expect(page).toHaveURL('/es' + card + code);
    expect(await page.evaluate(() => history.length)).toBe(entries);
    await expect(page.locator('html')).toHaveAttribute('lang', 'es');
    expect(await canvas!.evaluate((node) => node.isConnected)).toBe(true);
    await expect(page).toHaveTitle(/Sigue el paseo/);
    await expect(page.locator('.walk-map canvas')).toHaveAccessibleName('Mapa');
    await expect(links.last()).toBeHidden();
    await expect(page.getByTestId('walk-toggle')).toHaveAttribute('aria-expanded', 'false');
    await page.getByTestId('walk-toggle').click();
    await expect(page.locator('.walk-stats')).toContainText('Duración');
    await expect(page.getByTestId('walk-google')).toBeVisible();
    await page.getByTestId('walk-layers').click();
    await expect(page.getByTestId('walk-contours')).toContainText('Curvas de nivel');
    await page.getByTestId('walk-layers').click();
    expect(await flag()).toBe(flags[3]);
    for (const [width, height, size] of [
        [320, 568, 100],
        [320, 568, 200],
        [390, 844, 200],
        [740, 360, 100],
    ] as const) {
        await page.setViewportSize({ width, height });
        await page.evaluate((value) => (document.documentElement.style.fontSize = value + '%'), size);
        await fits(page);
        const brand = (await page.locator('.toolbar .brand').boundingBox())!;
        const tools = (await page.locator('.toolbar .bar-end').boundingBox())!;
        expect(brand.x + brand.width).toBeLessThanOrEqual(tools.x);
        await toggle.click();
        await expect(current).toHaveText('Español');
        await expect(links.last()).toBeInViewport({ ratio: 1 });
        await pictures(page, 'languages-' + width + '-' + size);
        await page.keyboard.press('Escape');
    }
    expect([...imagery, ...foreign]).toEqual([]);
});

test('a guest can register in a new tab without passing along the share or looking up an account', async ({
    page,
    baseURL,
}) => {
    await stubImagery(page, baseURL!, false);
    const reads: string[] = [];
    page.on('request', (request) => {
        if (new URL(request.url()).pathname.startsWith('/account/')) reads.push(request.url());
    });
    await page.route('**/api/public-walk**', (route) => route.fulfill({ json: { ...snapshot(), username: 'walker' } }));
    await page.goto(link);
    await page.getByTestId('walk-friend').click();
    const dialog = page.getByRole('dialog', { name: 'Add friend' });
    await expect(dialog).toContainText('@walker');
    await expect(dialog.getByTestId('walk-friend-confirm')).toHaveCount(0);
    const register = dialog.getByRole('link', { name: 'Create account' });
    await expect(register).toHaveAttribute('rel', 'noopener noreferrer');
    const [tab] = await Promise.all([page.context().waitForEvent('page'), register.click()]);
    await expect(tab).toHaveURL('/en/opprett-konto');
    expect(await tab.evaluate(() => [document.referrer, window.opener])).toEqual(['', null]);
    await tab.close();
    await expect(page).toHaveURL(link);
    expect(reads).toEqual([]);
});
