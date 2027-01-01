// Following a reviewed outing or a marked route of the route catalogue (`docs/map-screen.md`, R27) in the BUILT app: from its preview to the bar, with
// the real core measuring a made-up walk, over a stand-in for the catalogue (`outings-support.ts`). What the server answers and
// refuses is `tests/route_catalogue.rs`'s, and every sentence is `tests/components/RouteFinderPreview.test.ts`'s; here is what needs the
// browser: the position, the map's own layers and credits, the network that goes, and that nothing is asked for on the way.
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { bar, ends, metresOf, openFinder, openHalf, says, stopFollowing } from './follow-support';
import { steadyGeolocation } from './geolocation';
import {
    BACK,
    from,
    HERE,
    MARKED,
    NETWORK,
    outings,
    RING,
    ROUND,
    THROUGH,
    uuid,
    type Asked,
    type Made,
    withoutForecast,
    type Place,
} from './outings-support';
import { jumpTo, liveMapReady, mapCentre, pan, sourceData, stubImagery, watchForProblems } from './support';

const nb = JSON.parse(readFileSync('lang/nb.json', 'utf8')) as Record<string, string>;

test.use({ permissions: ['geolocation'], geolocation: HERE, reducedMotion: 'reduce' });
test.beforeEach(({ context }) => withoutForecast(context));
test.beforeEach(({ context }) => steadyGeolocation(context));

const row = (page: Page, made: Made) => page.getByTestId(`route-row-${uuid(made.n)}`);
const button = (page: Page) => page.getByTestId('route-follow');
async function open(page: Page, shown = ROUND) {
    await page.goto('/kart#find');
    await liveMapReady(page);
    await expect(row(page, shown)).toBeVisible();
}
async function look(page: Page, made: Made) {
    await row(page, made).click();
    await expect(button(page)).toBeVisible();
}
async function follow(page: Page, made: Made) {
    await look(page, made);
    await button(page).click();
    await expect(bar(page)).toContainText(made.name);
}
const moveTo = (context: BrowserContext, [longitude, latitude]: Place) =>
    context.setGeolocation({ longitude, latitude, accuracy: 8 });
/** The person at a place for two fixes: one alone takes nobody on the route off it, or back (R27). */
async function stand(page: Page, context: BrowserContext, [longitude, latitude]: Place) {
    for (const nudge of [0, 1e-6]) {
        await moveTo(context, [longitude, latitude + nudge]);
        await page.waitForTimeout(250);
    }
}
/** The person at each of these points of the line, one after another, and how far it is to its end from each, as the open sheet says. */
async function walk(page: Page, context: BrowserContext, made: Made, points: number[]) {
    const said: number[] = [];
    for (const at of points) {
        const before = (await ends(page))[1];
        await moveTo(context, made.line[at]!);
        await expect.poll(async () => (await ends(page))[1]).not.toBe(before);
        said.push((await ends(page))[1]);
    }
    return said;
}
const toEnd = async (page: Page) => (await ends(page))[1];
async function fullScreen(page: Page) {
    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-fullscreen').click();
}
/** What of the way it is walked the live map has now, and how far it is tilted. */
const mapHas = (page: Page) =>
    page.getByTestId('map-canvas').evaluate((element) => {
        const { map } = (element as any)[Symbol.for('turlink.live-map')];
        return {
            chosen: !!map.getSource('chosen-course'),
            followed: !!map.getSource('follow-course'),
            arrow: map.hasImage('way-arrow') as boolean,
            pitch: map.getPitch() as number,
        };
    });
/** The way the arrows go: the coordinates they are drawn along. */
const arrows = async (page: Page, of: 'chosen' | 'follow' = 'follow') =>
    ((await sourceData(page, `${of}-course`))?.features?.[0]?.geometry.coordinates ?? null) as Place[][] | null;
/** The followed line's names on the map. */
const course = async (page: Page) => {
    const data = await sourceData(page, 'follow-course');
    return data?.features?.slice(1).map((feature) => String(feature.properties.text)) ?? null;
};
/**
 * Where on the screen the outing's path is, some way along it, once the map has drawn what its camera sees. With reduced motion
 * the camera jumps, and until the next frame the picture, and what a press on it finds, are those of before.
 */
const onPath = (page: Page, made: Made) =>
    page.getByTestId('map-canvas').evaluate(
        async (element, place) => {
            const { map } = (element as any)[Symbol.for('turlink.live-map')];
            await new Promise((drawn) => {
                map.once('render', drawn);
                map.triggerRepaint();
            });
            const { x, y } = map.project(place);
            const box = map.getCanvas().getBoundingClientRect();
            return { x: box.x + x, y: box.y + y };
        },
        made.line[Math.floor(made.line.length / 2)]!,
    );
/** Where a place is on the screen, once the map has drawn what its camera sees. */
const onScreen = (page: Page, place: Place) =>
    page.getByTestId('map-canvas').evaluate(async (element, place) => {
        const { map } = (element as any)[Symbol.for('turlink.live-map')];
        await new Promise((resolve) => (map.loaded() ? resolve(null) : map.once('idle', resolve)));
        const { x, y } = map.project(place);
        const box = map.getCanvas().getBoundingClientRect();
        return { x: box.x + x, y: box.y + y };
    }, place);
/** The routes whose paths are in front now. */
const lit = (page: Page) =>
    page.getByTestId('map-canvas').evaluate((element) => {
        const { map } = (element as any)[Symbol.for('turlink.live-map')];
        const at = [0, 1].find((set) => map.getPaintProperty(`found-front-${set}`, 'line-layer-opacity') === 1);
        if (at === undefined) return [];
        const shown = map.queryRenderedFeatures({ layers: [`found-front-${at}`] });
        return [
            ...new Set(
                shown.filter((one: any) => one.state[`front${at}`]).map((one: any) => String(one.properties.route)),
            ),
        ];
    });
const pathsDrawn = (page: Page) =>
    expect
        .poll(() =>
            page.getByTestId('map-canvas').evaluate((element) => {
                const { map } = (element as any)[Symbol.for('turlink.live-map')];
                return map.getLayer('found-routes')
                    ? map.queryRenderedFeatures({ layers: ['found-routes'] }).length
                    : 0;
            }),
        )
        .toBeGreaterThan(0);
const credits = (page: Page) => page.getByTestId('map-credits-box').locator('.map-credits-text');
const CREDIT = `© Kartverket (Turrutebasen, CC BY 4.0, ${nb['routes.credit.processed']})`;

for (const [kind, width, height] of [
    ['a phone', 390, 844],
    ['a desktop', 1440, 900],
] as const) {
    test.describe(kind, () => {
        test.use({ viewport: { width, height } });

        test('About the trip opens only the followed route and closes straight back to guidance', async ({ page }) => {
            await outings(page);
            await open(page);
            await follow(page, ROUND);
            await openHalf(page, 'route');
            await page.getByTestId('map-follow-about').click();
            const details = page.getByTestId('route-open');
            await expect(details).toContainText(ROUND.name);
            await expect(details.getByTestId('route-favourite')).toBeVisible();
            await expect(page.getByTestId('route-tab-public')).toBeHidden();
            await page.keyboard.press('Escape');
            await expect(page.getByTestId('map-finder')).toBeHidden();
            await expect(bar(page)).toContainText(ROUND.name);
            await openHalf(page, 'route');
            await page.getByTestId('map-follow-about').click();
            await details.getByTestId('map-finder-close').click();
            await expect(page.getByTestId('map-finder')).toBeHidden();
            await expect(bar(page)).toContainText(ROUND.name);
        });

        test(`a round trip is followed from its start to its end, asking for nothing on the way, on ${kind}`, async ({
            page,
            context,
            baseURL,
        }) => {
            const problems = watchForProblems(page, baseURL!);
            const asked = await outings(page);
            await open(page);
            await look(page, ROUND);
            // Shown whole, in the direction it was reviewed in, before anything is followed.
            await expect.poll(async () => (await sourceData(page, 'chosen-course'))?.features?.length).toBe(2);
            expect(await arrows(page, 'chosen')).not.toEqual([]);
            await button(page).click();
            await expect(bar(page)).toContainText(ROUND.name);

            expect(asked.lines).toEqual([`${uuid(1)} 7`]);
            await expect(page.getByTestId('map-finder')).toHaveCount(0);
            await expect.poll(() => course(page)).toEqual([nb['routes.mark.start_end']]);
            await expect.poll(async () => (await mapHas(page)).chosen).toBe(false);
            const before = asked.all.length;
            // On it, and nothing more: no way is pointed out and nothing is said of what is left.
            await expect.poll(() => says(page)).toBe(nb['map.follow.on_route']);
            expect(await arrows(page)).toEqual([]);

            // A goal, the long way round: the arrows go from the person, and what is left falls.
            await openHalf(page, 'route');
            await walk(page, context, ROUND, [10]);
            await page.getByTestId('map-goal-end').click();
            await expect.poll(() => says(page)).toMatch(/^1,\d km til start$/);
            await expect.poll(async () => (await arrows(page))?.length).toBe(1);
            const last = ROUND.line.length - 1;
            const said = await walk(page, context, ROUND, [25, 50, 80, 110, last - 8]);
            expect(said).toEqual([...said].sort((a, b) => b - a));
            expect(metresOf(await says(page))).toBe(said.at(-1));
            const pale = (await sourceData(page, 'follow-walked'))!.geometry!.coordinates as unknown[];
            expect(pale.length).toBeGreaterThan(0);
            await moveTo(context, ROUND.line[last]!);
            await expect.poll(() => says(page)).toBe(nb['map.follow.on_route']);
            await expect.poll(() => arrows(page)).toEqual([]);

            expect(asked.all.slice(before)).toEqual([]);
            await stopFollowing(page);
            await expect.poll(async () => (await mapHas(page)).followed).toBe(false);
            expect((await sourceData(page, 'follow-route'))!.geometry!.coordinates).toEqual([]);
            // The always-on layer returns only after Stop. It does not need the walk's location or a list search.
            await expect.poll(() => asked.all.slice(before).sort()).toEqual(['/api/routes/map', '/api/routes/walkers']);
            expect(problems).toEqual([]);
        });
    });
}

test('a way out and back counts the way back too, and its arrows go one way', async ({ page, context }) => {
    await outings(page);
    await open(page);
    await follow(page, BACK);
    await expect.poll(() => course(page)).toEqual([nb['routes.mark.start'], nb['routes.mark.turn']]);
    const turn = BACK.line[BACK.turnsAt!]!;
    const half = Math.floor(BACK.turnsAt! / 2);
    await openHalf(page, 'route');
    await walk(page, context, BACK, [12]);
    await page.getByTestId('map-goal-end').click();
    const out = await walk(page, context, BACK, [half]);
    // On the way out to the turn alone: the way back lies on it.
    const ahead = (await arrows(page))!;
    expect(ahead).toHaveLength(1);
    expect(ahead[0]!.at(-1)![0]).toBeCloseTo(turn[0], 5);

    out.push(...(await walk(page, context, BACK, [BACK.turnsAt! - 9, BACK.turnsAt!])));
    const home = await walk(page, context, BACK, [BACK.turnsAt! + 12, BACK.line.length - 1 - half]);
    const all = [...out, ...home];
    expect(all).toEqual([...all].sort((a, b) => b - a));
    // The same place, on the way out and on the way back.
    expect(out[0]! - home.at(-1)!).toBeGreaterThan(700);
    const homeward = (await arrows(page))!;
    expect(homeward.at(-1)!.at(-1)![0]).toBeCloseTo(BACK.line[0]![0], 5);
});

test('a goal anywhere on the route is chosen with the keyboard, which is never lost', async ({ page, context }) => {
    await outings(page);
    await open(page);
    await follow(page, ROUND);
    await openHalf(page, 'route');
    await walk(page, context, ROUND, [10]);
    const along = page.getByRole('slider', { name: nb['map.follow.goal_along']! });
    await expect(along).toHaveAttribute('aria-valuetext', /^Ikke valgt\. Du er \d+\sm fra start$/);
    const goals = page.getByRole('group', { name: nb['map.follow.goal']! });
    await expect(goals.getByRole('button', { name: /Til start tilbake samme vei$/ })).toBeVisible();
    await expect(goals.getByRole('button', { name: /Til start videre langs ruten$/ })).toBeVisible();

    await page.getByTestId('map-follow-hide').focus();
    await page.keyboard.press('Tab');
    await expect(along).toBeFocused();
    await page.keyboard.press('PageUp');
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => says(page)).toMatch(/^\d+ m til målet$/);
    await expect.poll(async () => (await arrows(page))?.length).toBe(1);
    // What the map is told is the place the bar says: as far along the made line, give or take one of its points.
    const [said, goal] = [
        metresOf((await along.getAttribute('aria-valuetext'))!),
        metresOf(await says(page)) + (await ends(page))[0],
    ];
    expect(Math.abs(said - goal)).toBeLessThan(25);

    // The ends of the bar are those of the two buttons.
    const clear = page.getByTestId('map-goal-clear');
    for (const [key, end] of [
        ['End', 'end'],
        ['Home', 'start'],
    ] as const) {
        await along.press(key);
        const button = page.getByTestId(`map-goal-${end}`);
        await expect(button).toHaveAttribute('aria-pressed', 'true');
        await clear.press('Enter');
        await expect(clear).toHaveCount(0);
        await expect(button).toBeFocused();
    }
    await page.getByTestId('map-follow-whole').press('Enter');
    await expect(page.getByTestId('map-route-sheet')).toHaveCount(0);
    await expect(page.getByTestId('map-pair-route')).toBeFocused();
});

test('the bar of a way out and back goes past the turn', async ({ page, context }) => {
    await outings(page);
    await open(page);
    await follow(page, BACK);
    await openHalf(page, 'route');
    await walk(page, context, BACK, [12]);
    const along = page.getByTestId('map-goal-along');
    await along.press('End');
    const places = [Number(await along.inputValue())];
    for (let press = 0; press < 9; press++) {
        await along.press('PageDown');
        places.push(Number(await along.inputValue()));
    }
    expect(places).toEqual([...new Set(places)].sort((a, b) => b - a));
    expect(places.at(-1)).toBeLessThan(places[0]! / 5);
});

test('from anywhere it says how far the route is, and warns of nothing', async ({ page, context }) => {
    await outings(page);
    await open(page);
    await follow(page, THROUGH);
    await expect.poll(() => says(page)).toMatch(/^590 m til ruten$/);
    // The arrow in words, and by the compass however the map is turned.
    const half = page.getByTestId('map-pair-route');
    await expect(half).toHaveAccessibleName(/590.m til ruten mot nordvest$/);
    // Joined at its end, which is nearest: it has no one place to begin.
    for (const [place, away] of [
        [from(-420, 120), '300 m til ruten'],
        [from(-420, 325), '95 m til ruten'],
        [THROUGH.line.at(-2)!, nb['map.follow.on_route']!],
    ] as const) {
        await stand(page, context, place);
        await expect.poll(() => says(page)).toBe(away);
        await expect(page.getByTestId('map-follow-off')).toHaveCount(0);
    }
    await openHalf(page, 'route');
    const [back, on] = await ends(page);
    expect([back > 1500, on < 50]).toEqual([true, true]);
});

test('hiding route details returns to the bar and keeps the goal and alerts', async ({ page }) => {
    await outings(page);
    await open(page);
    await follow(page, ROUND);
    await openHalf(page, 'route');
    await page.getByTestId('map-goal-end').click();
    const route = page.getByTestId('map-pair-route');
    const goal = page.getByTestId('map-goal-end');
    await expect(goal).toHaveAttribute('aria-pressed', 'true');
    const hide = page.getByTestId('map-follow-hide');
    await expect(hide).toBeVisible();
    await expect(hide).toHaveAccessibleName(nb['map.follow.hide']!);
    await expect(hide).toHaveAttribute('title', nb['map.follow.hide']!);
    const box = (await hide.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    await hide.press('Enter');
    await expect(page.getByTestId('map-route-sheet')).toHaveCount(0);
    await expect(route).toHaveAttribute('aria-expanded', 'false');
    await expect(route).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(route).toHaveAttribute('aria-expanded', 'true');
    await expect(goal).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('map-follow-tell')).toHaveAttribute('aria-checked', 'true');
});

test('says when the position is lost, over full screen for whoever is to be told, and goes on when it is back', async ({
    page,
    context,
}) => {
    await outings(page);
    await open(page);
    await follow(page, ROUND);
    await expect.poll(() => says(page)).toBe(nb['map.follow.on_route']);
    await openHalf(page, 'route');
    await page.getByTestId('map-follow-tell').click();
    await fullScreen(page);
    await expect(bar(page)).not.toBeInViewport();

    await context.setGeolocation(null);
    await expect.poll(() => says(page)).toBe(nb['map.follow.no_position']);
    await expect(bar(page)).toBeInViewport();

    await moveTo(context, ROUND.line[12]!);
    await expect.poll(() => says(page)).toBe(nb['map.follow.on_route']);
    await expect(bar(page)).not.toBeInViewport();
});

test('goes on without a network once it has begun', async ({ page, context }) => {
    const asked = await outings(page);
    await open(page);
    await follow(page, ROUND);
    await openHalf(page, 'route');
    await walk(page, context, ROUND, [8]);
    const before = asked.all.length;
    await context.setOffline(true);
    const said = await walk(page, context, ROUND, [20, 40]);
    expect(said[1]!).toBeLessThan(said[0]!);
    await context.setOffline(false);
    await walk(page, context, ROUND, [60]);
    expect(asked.all.slice(before)).toEqual([]);
});

test('the title opens a terrain profile for a public path without reopening the finder', async ({ page }) => {
    // Move the synthetic loop onto the terrain archive the browser tests serve.
    const loop = {
        ...ROUND,
        line: ROUND.line.map(([lon, lat]): Place => [lon - HERE.longitude + 8.782, lat - HERE.latitude + 61.499]),
    };
    await outings(page, [loop]);
    await open(page, loop);
    await follow(page, loop);
    await openHalf(page, 'route');
    await page.getByTestId('map-goal-end').click();
    await page.getByTestId('map-follow-name').click();
    const facts = page.getByRole('complementary', { name: loop.name });
    await expect(facts.getByTestId('map-profile')).toHaveAttribute('data-state', 'drawn');
    await expect(facts).toContainText(nb['map.follow.terrain']!);
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    const canvas = page.getByTestId('map-canvas');
    const column = (await facts.boundingBox())!;
    expect(column.x + column.width).toBeLessThanOrEqual((await canvas.boundingBox())!.x + 1);
    const before = await mapCentre(page);
    await pan(page, 60);
    await expect.poll(() => mapCentre(page)).not.toEqual(before);
    await expect(facts).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect
        .poll(async () => {
            const map = (await canvas.boundingBox())!;
            const sheet = (await facts.boundingBox())!;
            return map.height > 140 && map.y + map.height <= sheet.y + 1;
        })
        .toBe(true);
    await facts.getByRole('button', { name: nb['nav.close'] }).click();
    await expect(page.getByTestId('map-follow-name')).toBeFocused();
    await expect(page.getByTestId('map-goal-end')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('map-follow-tell')).toHaveAttribute('aria-checked', 'true');
});

test('is followed while a walk is recorded, which has nothing of it', async ({ page, context }) => {
    await page.route('**/tiles/terrain-*.pmtiles*', (route) => route.fulfill({ status: 404 }));
    const asked = await outings(page);
    await open(page);
    await follow(page, ROUND);
    await expect.poll(() => says(page)).toBe(nb['map.follow.on_route']);
    await page.getByTestId('map-record').click();
    await page.getByTestId('map-zone-offer-skip').click();
    await openHalf(page, 'route');
    // Nothing is asked of the catalogue while one walks, so there is no way to its panel (R39).
    await expect(page.getByTestId('map-follow-about')).toHaveCount(0);
    const before = asked.all.length;
    const title = page.getByTestId('map-follow-name');
    await expect(title).toHaveAccessibleName(ROUND.name);
    await title.click();
    const facts = page.getByRole('complementary', { name: ROUND.name });
    await expect(facts).toContainText('© Kartverket');
    await expect(facts).toContainText(nb['routes.details.updated']!);
    await expect(facts).toContainText('2026');
    await expect(facts).toContainText(nb['map.numbers.distance']!);
    await expect(facts).toContainText(nb['map.follow.no_profile']!);
    await page.keyboard.press('Escape');
    await expect(title).toBeFocused();
    expect(asked.all.slice(before)).toEqual([]);
    await page.getByTestId('map-follow-hide').click();
    await expect(page.getByTestId('map-route-sheet')).toHaveCount(0);
    await expect(page.getByTestId('map-pair-walk')).toBeVisible();
    await openHalf(page, 'route');
    const said = await walk(page, context, ROUND, [10, 25, 40]);
    await expect(page.getByTestId('map-pair-walk')).toHaveAttribute('data-state', 'recording');
    expect(said[2]!).toBeLessThan(said[0]!);
    // What is on the device is the fixes; the outing is in none of its stores.
    const kept = await page.evaluate(async () => {
        const all: unknown[] = [];
        for (const { name } of await indexedDB.databases()) {
            const db = await new Promise<IDBDatabase>((done) => {
                const asked = indexedDB.open(name!);
                asked.onsuccess = () => done(asked.result);
            });
            for (const store of db.objectStoreNames)
                all.push(
                    await new Promise((done) => {
                        const asked = db.transaction(store).objectStore(store).getAll();
                        asked.onsuccess = () => done(asked.result);
                    }),
                );
            db.close();
        }
        return JSON.stringify([all, Object.entries(localStorage)]);
    });
    expect(kept).toContain('"lat"');
    for (const trace of [uuid(1), uuid(101), ROUND.name]) expect(kept).not.toContain(trace);
});

test.describe('what is not followed', () => {
    let asked: Asked;
    test.beforeEach(async ({ page }) => {
        asked = await outings(page);
        await open(page);
    });

    test('of two pressed fast the last is followed, and Escape cancels the next request', async ({ page }) => {
        const release = asked.hold();
        await look(page, BACK);
        await button(page).click();
        await expect(button(page)).toHaveText(nb['routes.follow.loading']!);
        // Loading starts before the recorder check. Exercise cancellation of a request already in flight.
        await expect.poll(() => asked.lines).toEqual([`${uuid(BACK.n)} 7`]);
        await page.keyboard.press('Escape');
        await look(page, ROUND);
        await button(page).click();
        release();
        await expect(bar(page)).toContainText(ROUND.name);
        await expect.poll(() => course(page)).toEqual([nb['routes.mark.start_end']]);

        await page.getByTestId('map-menu').click();
        await expect(page.getByTestId('map-menu-dialog')).toBeVisible();
        await expect(page.getByTestId('map-find')).toHaveCount(0);
        await page.keyboard.press('Escape');
        await stopFollowing(page);
        await openFinder(page);
        const again = asked.hold();
        await look(page, BACK);
        await button(page).click();
        await expect.poll(() => asked.lines.length).toBe(3);
        await page.keyboard.press('Escape');
        again();
        await expect(row(page, BACK)).toBeFocused();
        // Closing the list after Escape must not bring the cancelled follow back.
        await page.getByTestId('map-finder-close').click();
        await expect(bar(page)).toHaveCount(0);
    });

    test('another publication is shown first and takes another press', async ({ page }) => {
        await look(page, ROUND);
        asked.revision = '8';
        asked.tell(ROUND, { grade: 'demanding' });
        await button(page).click();
        await expect(page.getByTestId('route-follow-state')).toHaveText(nb['routes.follow.updated']!);
        await expect(page.getByTestId('route-open')).toContainText('Krevende');
        await expect(bar(page)).toHaveCount(0);
        await button(page).click();
        await expect(bar(page)).toContainText(ROUND.name);
        expect(asked.lines).toEqual([`${uuid(1)} 7`, `${uuid(1)} 8`]);
        expect(asked.previews).toHaveLength(2);
    });

    test('a temporary refusal can be retried, a suspended route cannot, and another can still be followed', async ({
        page,
        context,
    }) => {
        await look(page, BACK);
        asked.refusals.push({ status: 503 });
        await button(page).click();
        const state = page.getByTestId('route-follow-state');
        await expect(state).toHaveText(nb['routes.state.unavailable']!);

        asked.refusals.push({ status: 409, message: 'catalogue.follow.suspended' });
        await button(page).click();
        await expect(state).toContainText(nb['catalogue.follow.suspended']!);
        await expect(button(page)).toHaveCount(0);
        await expect(bar(page)).toHaveCount(0);
        await page.keyboard.press('Escape');
        await follow(page, ROUND);
        await expect.poll(() => says(page)).toBe(nb['map.follow.on_route']);
        await expect.poll(() => course(page)).toEqual([nb['routes.mark.start_end']]);
        await stand(page, context, from(-200, 200));
        await expect.poll(() => says(page)).toBe('200 m til ruten');
    });
});

test('its credit is on the map for as long as it is, on every map, in 3D, in full screen and on a narrow phone', async ({
    page,
    baseURL,
}) => {
    await page.setViewportSize({ width: 360, height: 740 });
    const { foreign } = await stubImagery(page, baseURL!);
    await outings(page);
    await open(page);
    await follow(page, ROUND);
    await page.getByTestId('map-credits-button').click();
    await expect(credits(page)).toContainText(CREDIT);
    await page.getByTestId('map-credits-ok').click();

    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-layer-satellite').click();
    await page.keyboard.press('Escape');
    await expect(credits(page)).toBeVisible();
    await expect(credits(page)).toContainText(CREDIT);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    await page.getByTestId('map-credits-ok').click();

    // On a phone it is in the layers panel while a route is followed.
    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-layers-menu').getByTestId('map-3d').click();
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await mapHas(page)).pitch).toBeGreaterThan(0);
    await fullScreen(page);
    await page.getByTestId('map-credits-button').click();
    await expect(credits(page)).toContainText(CREDIT);
    await page.getByTestId('map-fullscreen').click();

    // A style made again has all of it again, the arrows' picture too.
    await page.getByTestId('map-canvas').evaluate(async (element) => {
        const { map } = (element as any)[Symbol.for('turlink.live-map')];
        const loaded = new Promise<void>((done) => map.once('style.load', () => done()));
        const context = map.getCanvas().getContext('webgl2').getExtension('WEBGL_lose_context');
        map.once('webglcontextlost', () => setTimeout(() => context.restoreContext()));
        context.loseContext();
        await loaded;
    });
    await expect.poll(() => course(page)).toEqual([nb['routes.mark.start_end']]);
    await expect.poll(async () => (await mapHas(page)).arrow).toBe(true);

    await stopFollowing(page);
    await expect(credits(page)).not.toContainText('Turrutebasen');
    expect(foreign).toEqual([]);
});

test('one that is stopped while the graphics context is away is not on the map when it comes back', async ({
    page,
}) => {
    await outings(page);
    await open(page);
    await follow(page, ROUND);
    await expect.poll(() => course(page)).toEqual([nb['routes.mark.start_end']]);
    const canvas = page.getByTestId('map-canvas');
    await canvas.evaluate((element) => {
        const { map } = (element as any)[Symbol.for('turlink.live-map')];
        const lost = map.getCanvas().getContext('webgl2').getExtension('WEBGL_lose_context');
        (globalThis as any).lost = lost;
        return new Promise<void>((done) => {
            map.once('webglcontextlost', () => done());
            lost.loseContext();
        });
    });
    await stopFollowing(page);
    await canvas.evaluate((element) => {
        const { map } = (element as any)[Symbol.for('turlink.live-map')];
        return new Promise<void>((done) => {
            map.once('style.load', () => done());
            (globalThis as any).lost.restoreContext();
        });
    });
    await expect.poll(async () => (await sourceData(page, 'follow-route'))?.geometry?.coordinates).toEqual([]);
    expect((await mapHas(page)).followed).toBe(false);
    await expect(credits(page)).not.toContainText('Turrutebasen');
});

test('a pressed path opens that exact route, even when a reviewed outing covers it', async ({ page, baseURL }) => {
    const problems = watchForProblems(page, baseURL!);
    const asked = await outings(page);
    // The round trip has its row; the way out and back is on the map alone.
    asked.paths([ROUND]);
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page);
    await pathsDrawn(page);

    const [of, other] = [await onPath(page, ROUND), await onPath(page, BACK)];
    await page.mouse.move(of.x, of.y);
    await expect(row(page, ROUND)).toHaveClass(/trip-lifted/);
    await expect(page.locator('.route-label.shown')).toContainText(ROUND.name);
    await page.mouse.move(5, 5);
    await expect.poll(() => lit(page)).toEqual([]);
    await row(page, ROUND).hover();
    await expect.poll(() => lit(page)).toEqual([uuid(ROUND.n + 100)]);

    await page.mouse.click(of.x, of.y);
    await expect(page.getByTestId('route-open')).toBeVisible();
    await expect(page.getByTestId('route-preview-title')).toHaveText(ROUND.name);
    await expect(page.getByTestId('route-preview-reason')).toHaveText(nb['catalogue.follow.too_long']!);
    await expect(button(page)).toHaveCount(0);
    expect(asked.previews).toEqual([uuid(ROUND.n + 100)]);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('route-card')).toHaveCount(0);
    await expect(row(page, ROUND)).toBeVisible();

    const there = await onPath(page, BACK);
    expect(Math.hypot(there.x - other.x, there.y - other.y)).toBeLessThan(2);
    await page.mouse.click(there.x, there.y);
    await expect(page.getByTestId('route-open')).toBeVisible();
    await expect(page.getByTestId('route-preview-title')).toHaveText(BACK.name);
    await expect(page.getByTestId('route-preview-reason')).toHaveText(nb['catalogue.follow.too_long']!);
    await expect(button(page)).toHaveCount(0);
    expect(asked.previews).toEqual([uuid(ROUND.n + 100), uuid(BACK.n + 100)]);
    // The list still opens the reviewed outing as its own choice.
    await page.keyboard.press('Escape');
    await follow(page, ROUND);
    expect(asked.previews.at(-1)).toBe(uuid(ROUND.n));
    expect(problems).toEqual([]);
});

test('the words at an outing’s start and turn are clear of its line and of the map’s buttons on a phone', async ({
    page,
}) => {
    await outings(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page);
    /** How many of the words are drawn, how many of them lie under the buttons, and how many places of the line lie under them. */
    const words = async (made: Made, of = 'chosen') => {
        const tools = (await page.getByTestId('map-tools').boundingBox())!;
        const way = made.line.slice(0, (made.turnsAt ?? made.line.length - 1) + 1);
        return page.getByTestId('map-canvas').evaluate(
            (element, { tools, way, of }) => {
                const { map } = (element as any)[Symbol.for('turlink.live-map')];
                const layers = [`${of}-course-text`];
                if (!map.getLayer(layers[0])) return null;
                const box = map.getCanvas().getBoundingClientRect();
                const under = [
                    [tools.x - box.x, tools.y - box.y],
                    [tools.x + tools.width - box.x, tools.y + tools.height - box.y],
                ];
                return [
                    map.queryRenderedFeatures({ layers }).length,
                    map.queryRenderedFeatures(under, { layers }).length,
                    way.filter((place) => map.queryRenderedFeatures(map.project(place), { layers }).length).length,
                ];
            },
            { tools, way, of },
        );
    };
    for (const [made, count] of [
        [ROUND, 1],
        [BACK, 2],
        [THROUGH, 2],
    ] as const) {
        await look(page, made);
        await expect.poll(() => words(made)).toEqual([count, 0, 0]);
        await page.getByTestId('route-back').click();
    }

    // Followed, and the whole of it asked for again. Then with the way ahead up the screen, which is not north.
    await follow(page, BACK);
    await jumpTo(page, { lat: HERE.latitude, lon: HERE.longitude }, 12);
    await openHalf(page, 'route');
    await page.getByTestId('map-follow-whole').click();
    await expect.poll(() => words(BACK, 'follow')).toEqual([2, 0, 0]);
    /** Turns the map, and how far from its right edge the turn stands then, once all is drawn. */
    const turned = (bearing: number) =>
        page.getByTestId('map-canvas').evaluate(
            async (element, { bearing, place }) => {
                const { map } = (element as any)[Symbol.for('turlink.live-map')];
                map.setBearing(bearing);
                await new Promise((resolve) => map.once('idle', resolve));
                return map.getContainer().clientWidth - map.project(place).x;
            },
            { bearing, place: BACK.line[BACK.turnsAt!]! },
        );
    // Half of the longest words beside the buttons, which may be anywhere along that edge.
    expect(await turned(0)).toBeGreaterThan(118);
    await turned(180);
    expect(await words(BACK, 'follow')).toEqual([2, expect.any(Number), 0]);
});

/** The followed or looked-at course's marks: what each says and where it is. */
const marked = async (page: Page, of: 'chosen' | 'follow') => {
    const data = await sourceData(page, `${of}-course`);
    return (
        data?.features?.slice(1).map((feature) => ({
            text: String(feature.properties.text),
            at: feature.geometry.coordinates as number[],
        })) ?? null
    );
};
// Within half a metre: the preview's points have six decimals and the line's have all of them.
const mark = (key: string, place: Place) => ({ text: nb[key]!, at: place.map((value) => expect.closeTo(value, 5)) });

for (const [kind, width, height] of [
    ['a phone', 390, 844],
    ['a narrow phone', 320, 640],
    ['a desktop', 1440, 900],
] as const) {
    test(`a marked route is followed either way, to an end or to a place on the map, on ${kind}`, async ({
        page,
        context,
        baseURL,
    }) => {
        await page.setViewportSize({ width, height });
        const problems = watchForProblems(page, baseURL!);
        const asked = await outings(page, [MARKED]);
        const sent: string[] = [];
        context.on('request', (request) =>
            sent.push(`${request.url()} ${request.method()} ${request.postData() ?? ''}`),
        );
        await page.goto('/kart');
        await liveMapReady(page);
        // Ask where the person is before opening the list.
        await page.getByTestId('map-locate').click();
        await page.getByTestId('map-find').click();
        await look(page, MARKED);
        // Wait for each preview read once, by public id and version alone, before following.
        const routeUrl = `${baseURL}/api/routes/${uuid(MARKED.n)}`;
        await expect
            .poll(() => sent.filter((request) => request.startsWith(routeUrl + '/')).sort())
            .toEqual([
                `${routeUrl}/line?revision=7 GET `,
                `${routeUrl}/photos?revision=7 GET `,
                `${routeUrl}/reports?revision=7 GET `,
            ]);
        // What was asked on the way here is of the map's view. From here on the position is known and the route is open.
        sent.length = 0;
        await expect(button(page)).toHaveText(nb['routes.follow.start_route']!);
        await expect(page.getByTestId('route-follow-note')).toHaveText(nb['routes.follow.note']!);

        // Its two ends are the source's, wherever the person stands, and nothing says which way it is walked.
        const both = [mark('routes.mark.start', MARKED.line[0]!), mark('routes.mark.end', MARKED.line.at(-1)!)];
        await expect
            .poll(async () =>
                (await sourceData(page, 'route-contact'))?.features?.map((point) => point.geometry.coordinates),
            )
            .toEqual(both.map(({ at }) => at));
        expect(await marked(page, 'chosen')).toBeNull();
        await button(page).click();
        await expect(bar(page)).toContainText(MARKED.name);
        await expect.poll(() => marked(page, 'follow')).toEqual(both);

        // From its end towards its start.
        const last = MARKED.line.length - 1;
        const [third, half] = [last - Math.floor(last / 3), Math.floor(last / 2)];
        await openHalf(page, 'route');
        await walk(page, context, MARKED, [third]);
        const [back, on] = await ends(page);
        expect([back > on, Math.abs(back + on - 1015) < 25]).toEqual([true, true]);
        await page.getByTestId('map-goal-start').click();
        await expect.poll(() => says(page)).toBe(`${back} m til start`);
        await expect.poll(async () => (await arrows(page))?.at(-1)?.at(-1)?.[0]).toBeCloseTo(MARKED.line[0]![0], 5);
        await walk(page, context, MARKED, [half]);
        expect(metresOf(await says(page))).toBeLessThan(back);

        // A press on the line is another goal, and the same press again is none.
        const place = MARKED.line[third]!;
        const press = async () => {
            const { x, y } = await onScreen(page, place);
            await page.mouse.click(x, y);
        };
        await jumpTo(page, { lat: place[1], lon: place[0] }, 15);
        await press();
        await expect.poll(() => says(page)).toMatch(/^1\d0 m til målet$/);
        await expect.poll(() => course(page)).toContain(nb['map.follow.goal']);
        await press();
        await expect.poll(() => says(page)).toBe(nb['map.follow.on_route']);
        await expect.poll(() => course(page)).not.toContain(nb['map.follow.goal']);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

        // The position is in no request: after the route was opened only its line is asked for, by id and revision.
        expect(sent.filter((one) => one.includes('/api/') && !one.includes('/api/routes/map'))).toEqual([
            `${baseURL}/api/routes/${uuid(MARKED.n)}/geometry?revision=7 GET `,
        ]);
        expect(asked.lines).toEqual([`${uuid(MARKED.n)} 7`]);
        expect(problems).toEqual([]);
    });
}

for (const [kind, width, height] of [
    ['a phone', 390, 844],
    ['a desktop', 1440, 900],
] as const) {
    test(`a marked route that branches is followed as its lines, from one into another, on ${kind}`, async ({
        page,
        context,
        baseURL,
    }) => {
        await page.setViewportSize({ width, height });
        const problems = watchForProblems(page, baseURL!);
        await outings(page, [NETWORK]);
        await page.goto('/kart#find');
        await liveMapReady(page);
        await page.getByTestId('map-finder-close').click();
        await page.getByTestId('map-locate').click();
        await page.getByTestId('map-find').click();
        await look(page, NETWORK);
        await expect(page.getByTestId('route-preview-about')).toHaveText(nb['routes.preview.network']!);
        await expect(page.getByTestId('route-preview-reason')).toHaveCount(0);
        await button(page).click();
        await expect(bar(page)).toContainText(NETWORK.name);

        // All its lines are drawn, and no end of it is named.
        const linesOf = async (source: string) =>
            ((await sourceData(page, source))?.geometry?.coordinates ?? []) as Place[][];
        await expect.poll(async () => (await linesOf('follow-route')).length).toBe(3);
        expect((await marked(page, 'follow')) ?? []).toEqual([]);

        // Whose data it is has to be there also of a line with no words on it.
        await page.getByTestId('map-credits-button').click();
        await expect(credits(page)).toContainText(CREDIT);
        await page.getByTestId('map-credits-ok').click();

        // Up the first line, and past the junction into the third, which is drawn the other way.
        const [first, , third] = NETWORK.branches!;
        for (const at of [0, Math.floor(first!.length / 2), first!.length - 1]) await stand(page, context, first![at]!);
        const over = [...third!].reverse();
        for (const at of [8, 16]) await stand(page, context, over[at]!);
        await expect.poll(() => says(page)).toBe(nb['map.follow.on_route']);
        await expect.poll(async () => (await linesOf('follow-walked')).length).toBe(2);

        // A network has a combined length. Its lines do not make a single elevation profile.
        await openHalf(page, 'route');
        await page.getByTestId('map-follow-name').click();
        const facts = page.getByRole('complementary', { name: NETWORK.name });
        await expect(facts).toContainText(nb['routes.details.mapped']!);
        await expect(facts.getByTestId('map-profile')).toHaveCount(0);
        await page.keyboard.press('Escape');
        // The sheet has no end and no goal, and a press on the line chooses none.
        await expect(page.getByTestId('map-goal-start')).toHaveCount(0);
        await expect(page.getByTestId('map-goal-end')).toHaveCount(0);
        const place = first![Math.floor(first!.length / 2)]!;
        await jumpTo(page, { lat: place[1], lon: place[0] }, 16);
        const { x, y } = await onScreen(page, place);
        await page.mouse.click(x, y);
        await expect(page.getByTestId('map-follow-tell')).toHaveAttribute('aria-checked', 'false');
        expect((await marked(page, 'follow')) ?? []).toEqual([]);
        await page.getByTestId('map-follow-tell').click();
        await expect.poll(() => clashes(page, 'map-pair', 'map-route-sheet')).toEqual([]);

        // Whoever asked is told, wherever they leave it.
        await stand(page, context, from(-300, 100));
        await expect.poll(() => says(page)).toMatch(/ m til ruten$/);
        await expect(page.getByTestId('map-follow-off')).toHaveText(nb['map.follow.off_route']!);
        await stopFollowing(page);
        expect(problems).toEqual([]);
    });
}

/**
 * What of these parts lies outside the window or cannot be pressed at its corners, and which of their buttons are smaller than a finger
 * wants. What scrolls is looked at where it stands.
 */
const clashes = (page: Page, ...testids: string[]) =>
    page.evaluate((testids) => {
        const found: string[] = [];
        for (const testid of testids) {
            const part = document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
            if (!part) {
                found.push(`no ${testid}`);
                continue;
            }
            const own = part.getBoundingClientRect();
            if (own.left < 0 || own.top < 0 || own.right > innerWidth + 0.5 || own.bottom > innerHeight + 0.5)
                found.push(`${testid} is outside`);
            if (part.scrollWidth > part.clientWidth + 1) found.push(`${testid} is cut`);
            for (const button of part.matches('button') ? [part] : part.querySelectorAll<HTMLElement>('button')) {
                const { left, right, top, bottom, width, height } = button.getBoundingClientRect();
                if (top >= own.bottom || bottom > own.bottom + 0.5) continue;
                const name = button.dataset.testid!;
                // The words that take the goal away stand in a line of text, with room round them.
                if (width < 44 || height < (button.classList.contains('map-sheet-link') ? 32 : 44))
                    found.push(`${name} is small: ${width}x${height}`);
                for (const [x, y] of [
                    [left + 6, top + 6],
                    [right - 6, top + 6],
                    [left + 6, bottom - 6],
                    [right - 6, bottom - 6],
                ])
                    if (!button.contains(document.elementFromPoint(x!, y!))) found.push(`${name} is covered`);
            }
        }
        if (document.documentElement.scrollWidth > innerWidth) found.push('the page is wider than the window');
        return [...new Set(found)];
    }, testids);

const LONG: Made = { ...MARKED, name: 'Rundturen langs det lange vannet og over den våte myra' };
for (const [width, height] of [
    [320, 568],
    [320, 640],
    [390, 664],
    [390, 844],
    [667, 375],
    [844, 390],
    [1440, 900],
] as const) {
    test(`the bar, its sheets and the tools cover nothing and are covered by nothing at ${width}x${height}`, async ({
        page,
        context,
    }) => {
        await page.setViewportSize({ width, height });
        await outings(page, [LONG]);
        await page.goto('/kart');
        await liveMapReady(page);
        await page.getByTestId('map-find').click();
        await follow(page, LONG);
        await page.getByTestId('map-locate').click();
        const always = ['map-pair', 'map-menu', 'map-locate', 'map-layers'];
        await expect.poll(() => clashes(page, ...always)).toEqual([]);
        // The name is cut and the number whole.
        await stand(page, context, from(-300, 400));
        await expect.poll(() => says(page)).toMatch(/ m til ruten$/);
        await expect.poll(() => clashes(page, ...always)).toEqual([]);

        await openHalf(page, 'route');
        await page.getByTestId('map-goal-end').click();
        await expect.poll(() => clashes(page, ...always, 'map-route-sheet')).toEqual([]);
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        await openHalf(page, 'walk');
        await expect.poll(() => clashes(page, ...always, 'map-walk-sheet')).toEqual([]);
        // The person is in sight over the sheet: the map has them in the middle of what is left of it.
        const canvas = (await page.locator('.map-terrain').boundingBox())!;
        const at = (await page.locator('.position-dot').boundingBox())!;
        expect(at.y).toBeGreaterThan(canvas.y);
        expect(at.y + at.height).toBeLessThan(canvas.y + canvas.height);
        await page.getByTestId('map-pair-walk').click();
        await expect(page.getByTestId('map-walk-sheet')).toHaveCount(0);
    });
}

test('"Follow the route" rests while its line is on the way, and does not answer the pointer', async ({ page }) => {
    const asked = await outings(page, [MARKED]);
    await open(page, MARKED);
    await look(page, MARKED);
    const release = asked.hold();
    await button(page).click();
    await expect(button(page)).toHaveCSS('opacity', '0.6');
    await expect(button(page)).toHaveCSS('cursor', 'default');
    await expect(button(page)).toHaveCSS('box-shadow', 'none');
    release();
    await expect(bar(page)).toContainText(MARKED.name);
});

test('a marked loop is joined anywhere, and its goal is its start, one way round or the other', async ({
    page,
    context,
}) => {
    await outings(page, [RING]);
    await open(page, RING);
    await look(page, RING);
    await expect.poll(() => marked(page, 'chosen')).toBeNull();
    await button(page).click();
    await expect(bar(page)).toContainText(RING.name);
    await expect.poll(() => marked(page, 'follow')).toEqual([mark('routes.mark.start_end', RING.line[0]!)]);
    await openHalf(page, 'route');
    // On the last side, 300 m before the start one way and all the rest the other.
    await expect.poll(async () => (await toEnd(page)) > 250 && (await toEnd(page)) < 350).toBe(true);
    const [back, on] = await ends(page);
    expect(back).toBeGreaterThan(4 * on);
    await page.getByTestId('map-goal-start').click();
    await expect.poll(() => says(page)).toMatch(/^1,\d km til start$/);
    // On round it that way, and then the other: the same start is as far as the way there is.
    await moveTo(context, from(-140, 0));
    await expect.poll(() => toEnd(page)).toBeGreaterThan(400);
    await page.getByTestId('map-goal-end').click();
    await expect.poll(async () => metresOf(await says(page))).toBeLessThan(500);
});
