// What the specs about the account's trips on the map share (`trips.spec.ts`, `follow.spec.ts`, the map's accessibility spec):
// trips put on the server the way the app does it (`PUT`, `POST points`, `PATCH` to end), so that the map has something of the
// account's (`accounts-support.ts`) that this browser never recorded. The route is a straight line north from the middle of the
// example trip's box, a public fixture and nobody's place.
import { expect, type Page } from '@playwright/test';
import { SIZES, untidy } from './tidy';
import { readSegments, type Place } from './support';

/** The middle of the example trip's box: where the made-up routes start. */
export const START: Place = (() => {
    const { box } = readSegments('jotunheimen');
    return { lat: (box.south + box.north) / 2, lon: (box.west + box.east) / 2 };
})();

/** About 1 km of route: ten steps of 0.0009 degrees of latitude (100 m each) north from `from`, no drift east. */
export const STEP_DEG = 0.0009;
export const routeFrom = (from: Place, steps = 10): Place[] =>
    Array.from({ length: steps + 1 }, (_, i) => ({ lat: from.lat + i * STEP_DEG, lon: from.lon }));

/** A second tab can hide the synthetic route's start while the trip page is already open. */
export async function hideStart(page: Page) {
    await page.evaluate(
        (at) =>
            new Promise<void>((resolve, reject) => {
                const request = indexedDB.open('turlink-record');
                request.onsuccess = () => {
                    const tx = request.result.transaction('zones', 'readwrite');
                    tx.objectStore('zones').put({ id: 1, ...at, radius: 300, shift: { fraction: 0.45, bearing: 180 } });
                    tx.oncomplete = () => {
                        request.result.close();
                        resolve();
                    };
                    tx.onabort = () => reject(tx.error);
                };
                request.onerror = () => reject(request.error);
            }),
        START,
    );
}

/** Where a place is on the page's screen (page pixels), as the live map projects it: what a press on that place clicks. */
export const projectOnScreen = (page: Page, place: Place) =>
    page.evaluate((at) => {
        const host = document.querySelector('[data-map="host"]') as unknown as (Element & Record<symbol, any>) | null;
        const map = host?.[Symbol.for('turlink.live-map')]?.map;
        const point = map.project([at.lon, at.lat]);
        const box = map.getCanvas().getBoundingClientRect();
        return { x: box.left + point.x, y: box.top + point.y };
    }, place);

/** The framework's XSRF cookie, which a write sends back as a header. Reading `/account/me` makes sure there is one. */
export async function xsrf(page: Page): Promise<string> {
    await page.request.get('/account/me');
    const cookie = (await page.context().cookies()).find((one) => one.name === 'XSRF-TOKEN');
    if (!cookie) throw new Error('no XSRF-TOKEN cookie');
    return decodeURIComponent(cookie.value);
}

/**
 * Puts one finished trip of the signed-in account on the server, as the app's own upload does: created, its points sent with
 * their numbers, ended with a name. `startedAtMs` makes it the older or the newer. Returns what the server answered the end with.
 */
export async function seedTrip(
    page: Page,
    uuid: string,
    name: string,
    places: Place[],
    startedAtMs = Date.now() - 86_400_000,
    /** Omit or customise heights and start a new segment at each supplied point index. */
    {
        heights = true,
        breakAt = -1,
        steps,
    }: {
        heights?: boolean | ((seq: number) => number);
        breakAt?: number | number[];
        steps?: (seq: number) => number;
    } = {},
) {
    const headers = { 'X-XSRF-TOKEN': await xsrf(page), Accept: 'application/json' };
    const base = `/account/trips/${uuid}`;
    const created = await page.request.put(base, {
        headers,
        data: { started_at_ms: startedAtMs, activity: 'walking', utc_offset_s: 3600 },
    });
    expect([200, 201], `PUT ${base}`).toContain(created.status());
    const points = places.map((place, seq) => ({
        seq,
        t: startedAtMs + seq * 10_000,
        lat: place.lat,
        lon: place.lon,
        ...(steps && { steps: steps(seq) }),
        ...(heights && { ele: typeof heights === 'function' ? heights(seq) : 800 + seq * 7 }),
        ...((Array.isArray(breakAt) ? breakAt.includes(seq) : seq === breakAt) && { new_segment: true }),
    }));
    const sent = await page.request.post(`${base}/points`, { headers, data: { points } });
    expect(sent.status(), `POST ${base}/points: ${await sent.text()}`).toBe(200);
    const ended = await page.request.patch(base, {
        headers,
        data: { ended_at_ms: startedAtMs + places.length * 10_000, lang: 'nb', name },
    });
    expect(ended.status(), `PATCH ${base}: ${await ended.text()}`).toBe(200);
}

/** Give a newly registered synthetic walker a weight for the active calorie estimate. */
export async function setWeight(page: Page) {
    const field = page.locator('#body-measurements input[name="weight_kg"]');
    await field.fill('72');
    const patch = page.waitForResponse((r) => r.url().endsWith('/account/me') && r.request().method() === 'PATCH');
    await field.press('Enter');
    expect((await patch).ok()).toBe(true);
}

/** Check the owner controls separately from the full map and the sheet's scroll area. */
export async function captureWalk(page: Page, state: 'walk' | 'share' | 'saved', locale = '') {
    const shots = process.env.TURLINK_SHOTS;
    const area =
        state === 'saved'
            ? '.map-saved-details'
            : state === 'walk'
              ? '.stats-choice'
              : '[data-testid="share-walk-summary"]';
    for (const colorScheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme });
        await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
        for (const { width, height, letters } of [
            { width: 390, height: 844, letters: 1 },
            { width: 320, height: 568, letters: 1 },
            ...SIZES.filter((size) => shots || size.tag === 'mx' || size.tag === 'side'),
            ...(shots
                ? [
                      { width: 453, height: 747, letters: 1 },
                      { width: 1920, height: 1080, letters: 1 },
                  ]
                : []),
        ]) {
            await page.setViewportSize({ width, height });
            await page.evaluate(
                (scale) => (document.documentElement.style.fontSize = scale === 1 ? '' : scale * 100 + '%'),
                letters,
            );
            const label =
                state + (locale ? '-' + locale : '') + '-' + width + (letters > 1 ? '-large' : '') + '-' + colorScheme;
            await page.evaluate(() => document.fonts.ready);
            expect.soft(await untidy(page, area), label).toEqual([]);
            if (state === 'share') {
                // Creating a link must never cover the warning, a setting or the reader preview.
                const preview = (await page.getByTestId('share-preview').boundingBox())!;
                const submit = (await page.getByTestId('share-make').boundingBox())!;
                expect.soft(submit.y - preview.y - preview.height, label).toBeGreaterThanOrEqual(8);
            }
            if (state === 'saved') {
                const note = page.getByTestId('map-note-publish');
                if (width < 640) {
                    const terrain = (await page.locator('.map-terrain').boundingBox())!;
                    const panel = (await note.boundingBox())!;
                    const left = panel.x - terrain.x;
                    const right = terrain.x + terrain.width - panel.x - panel.width;
                    const bottom = terrain.y + terrain.height - panel.y - panel.height;
                    expect.soft([left, right, bottom], label).toEqual([12, 12, 12]);
                }
                const close = note.locator('.map-note-close');
                await expect(close).toBeInViewport();
                expect
                    .soft(
                        await close.evaluate((el) => {
                            const b = el.getBoundingClientRect();
                            return el.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2));
                        }),
                        label,
                    )
                    .toBe(true);
            }
            if (shots) await page.screenshot({ path: shots + '/' + label + '.png' });
        }
    }
    await page.setViewportSize({ width: 390, height: 844 });
}
