// Real account and editor. The fixture is made here and a separate synthetic recording goes through the owner controls.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { judge } from './accessibility';
import { register } from './accounts-support';
import { databaseMissing } from './database';
import { mapReady, openPage, placementTarget } from './support';
import { hideStart, routeFrom, seedTrip, START, xsrf } from './trips-support';

const labels: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string) => labels[key]!;
const points = routeFrom(START, 14);
const file = {
    name: 'park.gpx',
    mimeType: 'application/gpx+xml',
    buffer: Buffer.from(
        '<gpx version="1.1" creator="test"><wpt lat="' +
            points[5]!.lat +
            '" lon="' +
            START.lon +
            '"><name>P</name><desc>By the bench</desc><sym>parking</sym></wpt><trk><name>Park</name><trkseg>' +
            points
                .map(
                    ({ lat, lon }, i) =>
                        (i === 7 ? '</trkseg><trkseg>' : '') +
                        '<trkpt lat="' +
                        lat +
                        '" lon="' +
                        lon +
                        '"><ele>' +
                        i +
                        '</ele></trkpt>',
                )
                .join('') +
            '</trkseg></trk></gpx>',
    ),
};

async function menu(page: Page, command: string) {
    await page.locator('[data-tool="files"]:visible, [data-tool="files-more"]:visible').click();
    await page.locator('dialog[open] [data-menu="' + command + '"]').click();
}

async function fits(page: Page) {
    const body = page.locator('.publish-content');
    await expect
        .poll(() => body.evaluate((el) => [el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight]))
        .toEqual([0, 0]);
}

/** `recorded`: a walk starts without its places. Every other route starts with all of them. */
async function review(page: Page, { recorded = false, anonymous = false } = {}) {
    const panel = page.getByTestId('submit-route');
    await expect(panel.getByTestId('submission-title')).toBeVisible();
    await fits(page);
    await panel.getByTestId('route-next').click();
    const author = panel.getByTestId('route-author');
    await expect(author).toBeChecked();
    if (anonymous) await author.uncheck();
    const place = panel.locator('.plan-places input');
    if (recorded) await expect(place).toHaveCount(0);
    else await expect(place).toBeChecked();
    await fits(page);
    await panel.getByTestId('route-next').click();
    await expect(panel.locator('.publish-summary')).toContainText(
        t(anonymous ? 'community.editor.anonymous_label' : 'community.editor.byline'),
    );
    await fits(page);
    const submit = panel.getByTestId('route-next');
    await expect(submit).toBeDisabled();
    await panel.getByTestId('route-walked').check();
    await expect(submit).toBeDisabled();
    await panel.getByTestId('route-accepted').check();
    const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/account/contributed-routes') && r.request().method() === 'POST'),
        submit.click(),
    ]);
    expect(response.status()).toBe(200);
    await expect(page.getByTestId('route-library')).toContainText(t('community.editor.sent_note'));
    const { id } = await response.json();
    return (await (await page.request.get('/account/contributed-routes/' + id)).json()).route;
}

test.beforeEach(async ({ page }) => {
    test.skip(!!databaseMissing(), 'Needs the private browser database.');
    test.setTimeout(90_000);
    await register(page, t);
});

test('suggest a new marker on an existing route without creating a private copy', async ({ page }) => {
    const id = randomUUID();
    const path = '/account/contributed-routes/' + id;
    const toilet = { ...points[4]!, name: 'North', note: 'By the path', kind: 'toilet' };
    const route = {
        title: 'Park',
        description: '',
        segments: [points.map(({ lon, lat }, i) => [lon, lat, i])],
        places: [toilet],
        source: 'walk',
        activity: 'walking',
        grade: 'easy',
        finish: 'one_way',
        months: [6],
        suitable: [],
        access: '',
        author: 'TrailGuide',
        licence: 'CC-BY-4.0',
        walked_on: '2025-07-01',
        duration_s: 1240,
        changes: '',
    };
    await page.route(path + '/edit', (r) => r.fulfill({ json: { id, version_id: '93', revision: 3, route } }));
    await page.route(path + '/revisions', (r) => r.fulfill({ json: { id } }));
    const photos = [{ id: randomUUID(), ...points[7]!, method: 'gps' }];
    await page.route('/api/routes/' + id + '/photos?revision=93', (r) => r.fulfill({ json: { photos } }));
    await page.route('/account/route-photos/for/route/' + id, (r) => r.fulfill({ json: { photos } }));
    await page.route('/account/route-photos/*/*', (r) => r.fulfill({ path: 'public/icons/gpx-192.png' }));
    await page.route('/api/routes/photos/*/*', (r) => r.fulfill({ path: 'public/icons/gpx-192.png' }));
    await page.goto('/rediger-kart#amend=' + id + '.93');
    await mapReady(page);
    await expect(page.locator('[data-edit="toggle"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-tool=save]')).toHaveCount(0);
    const publish = page.locator('[data-tool=submit]:visible');
    await expect(publish).toHaveAccessibleName(t('gpx.picture.amend'));
    const photoPin = page.getByTestId('route-photo-marker');
    await expect(photoPin).toBeVisible();
    await photoPin.click();
    const gallery = page.getByTestId('route-photo-gallery');
    await expect(gallery.locator('.photo-large')).toBeVisible();
    await expect(gallery.getByRole('button', { name: t('community.editor.delete') })).toBeVisible();
    await gallery.getByRole('button', { name: t('community.photos.change'), exact: true }).click();
    await expect(gallery.getByRole('slider')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(gallery).toBeHidden();
    await page.getByTestId('add-place').click();
    await page.getByTestId('kind-parking').click();
    const target = await placementTarget(page);
    await page.mouse.click(target.x, target.y);
    await expect(page.getByTestId('placing-place')).toBeHidden();
    await publish.click();
    const panel = page.getByTestId('submit-route');
    const next = panel.getByTestId('route-next');
    await expect(panel.getByTestId('publish-start')).toHaveCount(0);
    await expect(next).toBeEnabled();
    await expect(panel.getByTestId('submission-date')).toHaveCount(0);
    await expect(panel.getByTestId('amendment-changes')).toHaveValue('');
    await expect(panel).not.toContainText(t('community.editor.invalid_details'));
    const changes = '• ' + t('community.editor.amend_added').replace('{items}', t('trip.story.parking').toLowerCase());
    await expect(panel.getByTestId('amendment-summary').getByRole('listitem')).toHaveText([changes]);
    const map = panel.getByTestId('plan-preview');
    const pin = map.locator('.plan-place-focus');
    await panel.getByTestId('amendment-place').click();
    await expect(pin).toBeInViewport({ ratio: 1 });
    await expect
        .poll(() =>
            pin.evaluate((el) => {
                const marker = el.getBoundingClientRect();
                const view = el.closest('.plan-map')!.getBoundingClientRect();
                return Math.hypot(
                    marker.x + marker.width / 2 - view.x - view.width / 2,
                    marker.y + marker.height / 2 - view.y - view.height / 2,
                );
            }),
        )
        .toBeLessThan(2);
    await map.locator('.plan-map-fit').click();
    await expect(pin).toHaveCount(0);
    await next.click();
    await expect(panel.getByTestId('route-author')).toHaveCount(0);
    await expect(panel).toContainText('TrailGuide');
    await expect(panel.locator('.plan-places input:checked')).toHaveCount(1);
    await expect(panel.locator('.plan-places')).not.toContainText(toilet.name);
    await expect(map.locator('.plan-place')).toHaveCount(2);
    await next.click();
    await expect(panel.getByTestId('amendment-summary')).toHaveText(changes);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(map).toBeHidden();
    await panel.getByTestId('amendment-place').click();
    await expect(pin).toBeInViewport({ ratio: 1 });
    await expect(panel).toContainText(t('community.editor.amend_places_terms').replace('{licence}', route.licence));
    await expect(panel.getByTestId('route-walked')).toHaveCount(0);
    await expect(panel).not.toContainText('community.editor.');
    await expect(next).toBeDisabled();
    await panel.getByTestId('route-accepted').check();
    const [request] = await Promise.all([page.waitForRequest(path + '/revisions'), next.click()]);
    expect(request.method()).toBe('POST');
    const data = request.postDataJSON();
    expect(data).toMatchObject({ changes, revision: 3, accepted: true, walked: false, route: { title: 'Park' } });
    expect(data.route.segments[0]).toHaveLength(points.length);
    expect(data.route.places).toMatchObject([{ kind: 'toilet', name: toilet.name }, { kind: 'parking' }]);
    expect(data).not.toHaveProperty('plan_id');
    expect(data).not.toHaveProperty('trip_id');
    await expect(page.getByTestId('route-library').getByRole('link')).toHaveAttribute('href', '/kart/?r=' + id);
    expect((await (await page.request.get('/account/route-plans')).json()).plans).toHaveLength(0);
});

test('a drawing opens with its places checked and the full Sharing label on a narrow phone', async ({ page }) => {
    const route = {
        title: 'Park',
        source: 'drawing',
        segments: [points.map(({ lon, lat }, i) => [lon, lat, i])],
        places: ['campfire', 'hut', 'parking'].map((kind, i) => ({ ...points[2 + 4 * i]!, kind })),
    };
    const saved = await page.request.post('/account/route-plans', {
        headers: { 'X-XSRF-TOKEN': await xsrf(page) },
        data: { route },
    });
    expect(saved.ok()).toBe(true);
    await page.setViewportSize({ width: 360, height: 740 });
    await openPage(page, '/es/rediger-kart');
    await page.locator('[data-open="library"]').click();
    await page.getByTestId('open-plan').click();
    await page.locator('[data-tool=submit]:visible').click();
    const sharing = page.getByTestId('publish-step-2');
    await sharing.click();
    await expect(page.locator('.plan-places input:checked')).toHaveCount(3);
    const label = sharing.locator('b');
    await expect(label).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const lines = await label.evaluate((el) =>
        Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight)),
    );
    expect(lines).toBe(1);
});

test('reopen a private plan on a phone and publish all of it with the default byline', async ({ page }) => {
    await openPage(page);
    await page.locator('#gpx-file').setInputFiles(file);
    await menu(page, 'cloud-save');
    await page.getByTestId('plan-title').fill('My park');
    await page.getByTestId('save-plan').click();
    await expect(page.getByTestId('route-library')).toContainText(t('community.editor.saved_note'));
    expect((await (await page.request.get('/account/contributed-routes')).json()).routes).toHaveLength(0);
    await page.setViewportSize({ width: 375, height: 760 });
    await page.reload();
    await page.locator('[data-open="library"]').click();
    await page.getByTestId('open-plan').filter({ hasText: 'My park' }).click();
    await expect(page.locator('[data-edit="toggle"]')).toHaveAttribute('aria-pressed', 'true');
    await page.locator('[data-tool=submit]:visible').click();
    await expect(page.getByTestId('route-next')).toContainText(t('community.editor.join'));
    await fits(page);
    await expect(page.getByTestId('route-next')).toBeInViewport();
    await page.getByTestId('route-next').click();
    await page.getByTestId('submission-title').fill('Public park');
    await page.locator('.publish-extra summary').click();
    await fits(page);
    await page.locator('.publish-extra summary').click();
    const date = page.getByTestId('submission-date');
    await expect(date).toHaveAttribute('value', '');
    await date.click();
    const calendar = page.locator('dialog[open]:has(> .walk-calendar)');
    await expect(calendar).toBeInViewport({ ratio: 1 });
    await expect(calendar.locator('button[aria-current="date"]')).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    const yesterday = await calendar.locator('button[tabindex="0"]').getAttribute('value');
    await page.keyboard.press('Enter');
    await expect(date).toBeFocused();
    await expect(date).toHaveAttribute('value', yesterday!);
    const description = 'A forest path by the lake. '.repeat(12).trim();
    await page.getByTestId('submission-description').fill(description);
    const published = await review(page);
    expect(published.author).toBeTruthy();
    await page
        .getByTestId('route-library')
        .getByRole('button', { name: t('community.editor.submissions') })
        .click();
    await expect(page.locator('.plan-status[data-status="pending"]')).toBeVisible();
    const submitted = page.getByTestId('route-library').getByRole('article');
    await expect(submitted).toContainText('Public park');
    await expect(submitted.getByTestId('suggestion-trace')).toBeVisible();
    expect(published.title).toBe('Public park');
    expect(published.walked_on).toBe(yesterday);
    expect(published.description).toBe(description);
    expect(published.segments).toHaveLength(1);
    expect(published.segments[0].length).toBeGreaterThan(7);
    expect(published.places[0]).toMatchObject({ kind: 'parking', note: 'By the bench' });
    expect(published.segments[0]).toHaveLength(points.length);
    const plans = (await (await page.request.get('/account/route-plans')).json()).plans;
    expect(plans).toHaveLength(1);
    expect(plans[0].title).toBe('My park');
});

test('the open route can still be saved after it was deleted on another device', async ({ page }) => {
    await openPage(page);
    await page.locator('#gpx-file').setInputFiles(file);
    await menu(page, 'cloud-save');
    await page.getByTestId('save-plan').click();
    const library = page.getByTestId('route-library');
    await expect(library).toContainText(t('community.editor.saved_note'));
    await library.getByRole('button', { name: t('community.editor.plans') }).click();
    await page.getByTestId('open-plan').click();
    await expect(page.locator('[data-edit="toggle"]')).toHaveAttribute('aria-pressed', 'true');
    const plans = async () => (await (await page.request.get('/account/route-plans')).json()).plans;
    const deleteElsewhere = async () => {
        const [{ id, revision }] = await plans();
        const answer = await page.request.delete('/account/route-plans/' + id, {
            headers: { 'Sec-Fetch-Site': 'same-origin' },
            data: { revision },
        });
        expect(answer.status()).toBe(204);
        return id;
    };
    const opened = await deleteElsewhere();
    const save = page.locator('[data-tool="save"]');
    await save.click();
    await page.getByTestId('plan-title').fill('Rescued park');
    await page.getByTestId('save-plan').click();
    await expect(library).toContainText(t('community.editor.gone_note'));
    await expect(page.getByTestId('plan-title')).toHaveValue('Rescued park');
    await page.getByTestId('save-plan').click();
    await expect(library).toBeHidden();
    // From here the page saves over the new plan, and does not make another one each time.
    await save.click();
    await page.getByTestId('save-plan').click();
    await expect(library).toContainText(t('community.editor.saved_note'));
    const kept = await plans();
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ title: 'Rescued park', revision: 2 });
    expect(kept[0].id).not.toBe(opened);
    // Save as leaves the old plan behind anyway, so nobody needs to hear that it is gone.
    await library.getByRole('button', { name: t('community.editor.done') }).click();
    await deleteElsewhere();
    await menu(page, 'save-as');
    await page.getByTestId('plan-title').fill('Third park');
    await page.getByTestId('save-plan').click();
    await expect(library).toBeHidden();
    expect(await plans()).toMatchObject([{ title: 'Third park', revision: 1 }]);
});

test('pressing Send again after a lost answer leaves one suggestion', async ({ page }) => {
    const id = randomUUID();
    await seedTrip(page, id, 'Forest path', points);
    await page.goto('/turer/' + id + '#suggest');
    const panel = page.getByTestId('submit-route');
    await panel.getByTestId('publish-step-3').click();
    await panel.getByTestId('route-walked').check();
    await panel.getByTestId('route-accepted').check();
    const answers: number[] = [];
    await page.route('**/account/contributed-routes', async (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        const response = await route.fetch();
        answers.push(response.status());
        // The first one is stored. Only its answer never comes back.
        return answers.length === 1 ? route.abort() : route.fulfill({ response });
    });
    const library = page.getByTestId('route-library');
    await panel.getByTestId('route-next').click();
    await expect(library).toContainText(t('community.editor.failed'));
    await panel.getByTestId('route-next').click();
    await expect(library).toContainText(t('community.editor.sent_note'));
    expect(answers).toEqual([200, 200]);
    const { routes } = await (await page.request.get('/account/contributed-routes')).json();
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({ title: 'Forest path', status: 'pending', revision: 1 });
});

test('a timed file brings its day in Norway and the calendar can be dismissed or cleared', async ({ page }) => {
    await openPage(page);
    const timed = file.buffer.toString().replace('</ele>', '</ele><time>2025-06-20T22:30:00Z</time>');
    await page.locator('#gpx-file').setInputFiles({ ...file, buffer: Buffer.from(timed) });
    await page.locator('[data-tool=submit]:visible').click();
    await page.getByTestId('route-next').click();
    const date = page.getByTestId('submission-date');
    await expect(date).toHaveAttribute('value', '2025-06-21');
    await expect(date).toHaveAccessibleDescription(new RegExp(t('community.editor.date_file')));
    await date.click();
    const calendar = page.locator('dialog[open]:has(> .walk-calendar)');
    await expect(calendar).toBeInViewport({ ratio: 1 });
    await expect(calendar.locator('button[tabindex="0"]')).toHaveAttribute('value', '2025-06-21');
    await page.keyboard.press('Escape');
    await expect(date).toBeFocused();
    await expect(date).toHaveAttribute('value', '2025-06-21');
    await date.click();
    const today = await page.evaluate(() =>
        new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Oslo' }).format(new Date()),
    );
    await calendar.getByTestId('walk-today').click();
    await expect(date).toHaveAttribute('value', today);
    await page.getByTestId('submission-date-clear').click();
    await expect(date).toHaveAttribute('value', '');
    await fits(page);
});

/** The licence is a link in a line of text, and the credit button the map library's: neither has to be 44 px. */
const INLINE = /licence|maplibregl/;

test('include an off-path marker photo saved by the app only after selecting that place', async ({ page }) => {
    const trip = randomUUID();
    const place = randomUUID();
    await seedTrip(page, trip, 'Forest trail', points);
    const headers = { 'X-XSRF-TOKEN': await xsrf(page), Accept: 'application/json' };
    const spot = { lat: points[7]!.lat, lon: START.lon + 0.003 };
    const path = '/account/trips/' + trip;
    const saved = await page.request.put(path + '/places/' + place, {
        headers,
        data: { ...spot, kind: 'water', name: 'Spring' },
    });
    expect(saved.ok()).toBe(true);
    const { revision } = await (await page.request.get(path + '/corrections')).json();
    const result = await page.request.post('/account/route-photos/for/trip/' + trip, {
        headers,
        data: {
            ...spot,
            revision,
            place_id: place,
            method: 'manual',
            description: 'Made-up private words',
            image: readFileSync('public/icons/gpx-192.png', 'base64'),
        },
    });
    expect(result.status()).toBe(201);
    await page.goto('/turer/' + trip + '#suggest');
    const panel = page.getByTestId('submit-route');
    await panel.getByTestId('publish-step-2').click();
    const photo = panel.locator('.publication-photos input');
    await expect(photo).toHaveCount(0);
    await panel.locator('.plan-places input').check();
    await expect(photo).not.toBeChecked();
    await photo.check();
    const thumbnail = panel.locator('.publication-photos img');
    await expect(thumbnail).not.toHaveJSProperty('naturalWidth', 0);
    if (process.env.TURLINK_SHOTS) {
        for (const [width, height] of [
            [1280, 800],
            [360, 740],
        ] as const) {
            await page.setViewportSize({ width, height });
            for (const colorScheme of ['light', 'dark'] as const) {
                await page.emulateMedia({ colorScheme });
                await thumbnail.scrollIntoViewIfNeeded();
                await expect(thumbnail).toBeInViewport({ ratio: 1 });
                await page.screenshot({ path: `${process.env.TURLINK_SHOTS}/walk-photo-${width}-${colorScheme}.png` });
            }
        }
    }
    // What the album says about the photo is shown before it is published, and can be changed without touching the album.
    const { id } = await result.json();
    const words = panel.getByTestId('publication-texts').getByRole('textbox');
    await expect(words).toHaveValue('Made-up private words');
    await words.fill('A spring');
    await judge(page, 'Sharing step', { dialog: true, apart: INLINE });
    await panel.getByTestId('route-next').click();
    await expect(panel.getByTestId('publication-words')).toHaveText('A spring');
    await judge(page, 'Confirm step', { dialog: true, apart: INLINE });
    await panel.getByTestId('route-walked').check();
    await panel.getByTestId('route-accepted').check();
    const [sent] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/account/contributed-routes') && r.request().method() === 'POST'),
        panel.getByTestId('route-next').click(),
    ]);
    expect(sent.status()).toBe(200);
    expect(sent.request().postDataJSON().photo_ids).toEqual([id]);
    expect(sent.request().postDataJSON().photo_descriptions).toEqual({ [id]: 'A spring' });
    const album = await page.request.get('/account/route-photos/for/trip/' + trip);
    expect((await album.json()).photos[0].description).toBe('Made-up private words');
    expect(sent.request().postData()).not.toContain(place);
});

test('suggest a trimmed continuous part of an owner walk without editing its recorded points', async ({ page }) => {
    const id = randomUUID();
    await seedTrip(page, id, 'Forest path', points, Date.parse('2025-02-10T23:45:00Z'));
    await page.setViewportSize({ width: 1728, height: 878 });
    await page.goto('/turer/' + id + '#suggest');
    await expect(page.getByTestId('plan-preview')).toBeVisible();
    await page.locator('.plan-height summary').click();
    await fits(page);
    await page.getByTestId('route-next').click();
    await page.locator('.publish-extra summary').click();
    await fits(page);
    await page.locator('.publish-extra summary').click();
    await expect(page.getByTestId('submission-title')).toHaveValue('Forest path');
    await expect(page.getByTestId('submission-date')).toHaveAttribute('value', '');
    const published = await review(page, { anonymous: true, recorded: true });
    expect(published.source).toBe('walk');
    expect(published.walked_on).toBeNull();
    expect(published.author).toBeNull();
    expect(published.segments[0].length).toBeLessThan(points.length);
    expect(published.segments[0][0]).toHaveLength(3);
    expect((await (await page.request.get('/account/trips/' + id)).json()).track.count).toBe(points.length);
});

test('publish a whole walk including decimal heights and two breaks from the finished trip and preserve the original', async ({
    page,
}) => {
    const id = randomUUID();
    await seedTrip(page, id, 'Woodland loop', points, undefined, {
        breakAt: [5, 9],
        heights: (i) => 62.1234567891234 + Math.sin(i),
    });
    await page.goto('/turer/' + id);
    await page.getByTestId('contribute-walk').click();
    const panel = page.getByTestId('submit-route');
    await expect(panel).toContainText(t('community.editor.audience'));
    await expect(panel.getByTestId('route-segment')).toHaveValue('-1');
    await expect(panel.getByTestId('route-next')).toBeInViewport();
    await expect(panel.getByTestId('publish-joins')).toBeVisible();
    const preview = panel.getByTestId('plan-preview');
    const pins = preview.locator('.plan-pin');
    await expect(pins).toHaveCount(2);
    const span = () =>
        pins.evaluateAll(([a, b]) => Math.abs(a!.getBoundingClientRect().top - b!.getBoundingClientRect().top));
    const whole = await span();
    await fits(page);
    await panel.getByTestId('inspect-gap').click();
    await expect.poll(span).toBeGreaterThan(whole * 1.5);
    await panel.getByTestId('publish-step-1').click();
    await expect.poll(span).toBeLessThanOrEqual(whole * 1.45);
    await panel.getByTestId('publish-step-0').click();
    await page.setViewportSize({ width: 375, height: 760 });
    await fits(page);
    await expect(panel.getByTestId('publish-whole')).toBeInViewport();
    await expect(preview.locator('.maplibregl-ctrl-attrib-inner')).toBeHidden();
    for (const pin of await preview.locator('.plan-pin').all()) await expect(pin).toBeInViewport();
    await panel.getByTestId('publish-whole').click();
    await expect(panel.getByTestId('publish-start')).toHaveValue('0');
    await expect(panel.getByTestId('publish-end')).toHaveValue(String(points.length - 1));
    await panel.getByTestId('publish-step-3').click();
    await expect(panel.getByTestId('confirm-joins')).not.toBeChecked();
    await fits(page);
    await panel.getByTestId('publish-step-0').click();
    await panel.getByTestId('route-next').click();
    await expect(panel.getByTestId('submission-date-clear')).toBeDisabled();
    await expect(panel.getByTestId('submission-date')).toHaveAttribute('value', '');
    const published = await review(page, { recorded: true });
    expect(published.walked_on).toBeNull();
    expect(published.segments).toHaveLength(1);
    expect(published.segments[0]).toHaveLength(points.length);
    const { track } = await (await page.request.get('/account/trips/' + id)).json();
    expect(track.starts).toEqual(expect.arrayContaining([5, 9]));
    expect(published.segments[0][6][2]).toBe(track.ele[6]);
});

test('preview map zoom controls and wheel keep the selected route available on a phone', async ({ page }) => {
    const id = randomUUID();
    await seedTrip(page, id, 'Lake trail', points);
    await page.setViewportSize({ width: 375, height: 760 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/turer/' + id + '#suggest');
    const preview = page.getByTestId('plan-preview');
    const pins = preview.locator('.plan-pin');
    await expect(pins).toHaveCount(2);
    const span = () =>
        pins.evaluateAll(([a, b]) => Math.abs(a!.getBoundingClientRect().top - b!.getBoundingClientRect().top));
    const reset = preview.getByRole('button', { name: t('community.editor.preview_fit') });
    await expect(reset).toBeInViewport({ ratio: 1, timeout: 5000 });
    for (const control of await preview.locator('button.square').all())
        await expect(control.locator('svg:has(path)')).toBeVisible();
    await reset.click();
    const start = await span();
    expect(start).toBeGreaterThan(20);
    await preview.getByRole('button', { name: t('community.editor.preview_zoom_in') }).click();
    await expect.poll(span).toBeGreaterThan(start * 1.5);
    await preview.getByRole('button', { name: t('community.editor.preview_zoom_out') }).click();
    await expect.poll(async () => Math.abs((await span()) - start)).toBeLessThan(3);
    await preview.locator('canvas').hover();
    await page.mouse.wheel(0, -300);
    await expect.poll(span).toBeGreaterThan(start * 1.1);
    await reset.click();
    for (const pin of await pins.all()) await expect(pin).toBeInViewport();
    await expect.poll(async () => Math.abs((await span()) - start)).toBeLessThan(3);
});

test('filter suggestions with their own previews and reach secondary actions on a phone', async ({ page }) => {
    const id = randomUUID();
    await seedTrip(page, id, 'Forest path', points);
    await page.goto('/turer/' + id + '#suggest');
    const back = page.getByTestId('submit-route').getByRole('button', { name: t('community.editor.back') });
    await expect(back).toBeVisible();
    const pending = {
        id: randomUUID(),
        revision: 1,
        updated_at: '2025-06-21T10:00:00Z',
        title: 'Forest path',
        status: 'pending',
        reason: null,
        published: false,
        distance_m: 1400,
        preview: points.map(({ lon, lat }) => [lon, lat]),
    };
    const published = {
        ...pending,
        id: randomUUID(),
        title: 'Lake loop',
        status: 'accepted',
        published: true,
        preview: [
            [10, 60],
            [10.01, 60.01],
            [10.02, 60],
            [10, 60],
        ],
    };
    let reads = 0;
    await page.route('**/account/contributed-routes', (route) => {
        reads++;
        return route.fulfill({ json: { open: true, terms: 'v1', routes: [pending, published] } });
    });
    await back.click();
    const list = page.getByTestId('route-library');
    const tabs = list.getByTestId('suggestion-tabs');
    const rows = list.getByRole('article');
    const dialog = page.locator('dialog[open]:has([data-testid="suggestion-tabs"])');
    for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 760 });
        await expect(tabs.getByTestId('suggestion-filter-all')).toHaveAttribute('aria-pressed', 'true');
        await expect(rows.getByTestId('suggestion-trace')).toHaveCount(2);
        await expect
            .poll(() => dialog.evaluate((el) => [el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight]))
            .toEqual([0, 0]);
        for (const row of await rows.all())
            await expect(row.getByTestId('suggestion-trace')).toBeInViewport({ ratio: 1 });
        await tabs.getByTestId('suggestion-filter-pending').click();
        await expect(rows).toHaveCount(1);
        await expect(rows).toContainText(pending.title);
        await tabs.getByTestId('suggestion-filter-published').click();
        await expect(rows).toHaveCount(1);
        await expect(rows.getByRole('link')).toHaveAttribute('href', '/kart/?r=' + published.id);
        await tabs.getByTestId('suggestion-filter-all').click();
    }
    const lake = rows.filter({ hasText: published.title });
    await lake.getByTestId('suggestion-actions').click();
    const remove = lake.getByText(t('community.editor.delete'), { exact: true });
    await expect(remove).toBeInViewport({ ratio: 1 });
    await remove.click();
    await expect(list).toContainText(t('community.editor.delete_public'));
    await expect(list).toContainText(published.title);
    expect(reads).toBe(1);
});

test('a hidden zone added before sending requires a separate decision on the reviewed copy', async ({ page }) => {
    const id = randomUUID();
    await seedTrip(page, id, 'Woodland trail', points);
    await page.goto('/turer/' + id + '#suggest');
    const panel = page.getByTestId('submit-route');
    await panel.getByTestId('publish-whole').click();
    await panel.getByTestId('publish-step-3').click();
    await panel.getByTestId('route-walked').check();
    await panel.getByTestId('route-accepted').check();
    await hideStart(page);
    const sent: string[] = [];
    page.on('request', (request) => {
        if (request.method() === 'POST' && request.url().endsWith('/account/contributed-routes'))
            sent.push(request.postData()!);
    });
    await panel.getByTestId('route-next').click();
    const confirm = panel.getByTestId('zone-send-anyway');
    await expect(confirm).toBeVisible();
    await expect(panel.getByTestId('plan-preview')).toBeVisible();
    expect(sent).toHaveLength(0);
    await page.setViewportSize({ width: 390, height: 760 });
    await fits(page);
    await expect(panel.getByTestId('zone-go-back')).toBeInViewport({ ratio: 1 });
    await expect(confirm).toBeInViewport({ ratio: 1 });
    await confirm.click();
    await expect(page.getByTestId('route-library')).toContainText(t('community.editor.sent_note'));
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!).route.segments[0]).toHaveLength(points.length);
    expect(sent[0]).not.toMatch(/zone|shift|bearing|radius/i);
});

test('the library and every step to the public route can be gone through and read with the keyboard alone', async ({
    page,
}) => {
    test.setTimeout(120_000);
    await openPage(page);
    for (const title of ['Park', 'Lake']) {
        const saved = await page.request.post('/account/route-plans', {
            headers: { 'X-XSRF-TOKEN': await xsrf(page) },
            data: {
                route: {
                    title,
                    source: 'drawing',
                    segments: [points.map(({ lon, lat }, i) => [lon, lat, i])],
                    places: [],
                },
            },
        });
        expect(saved.ok()).toBe(true);
    }
    await page.locator('#gpx-file').setInputFiles(file);
    await menu(page, 'library');
    const library = page.getByTestId('route-library');
    const press = async (control: ReturnType<Page['locator']>) => {
        await control.focus();
        await page.keyboard.press('Enter');
    };
    const park = library.getByRole('article', { name: 'Park', exact: true });
    const button = (key: string, within = library) => within.getByRole('button', { name: t(key), exact: true });
    await expect(park).toBeVisible();
    await judge(page, 'the private routes', { dialog: true });
    await press(button('community.editor.rename', park));
    const name = library.getByLabel(t('community.editor.title'));
    await expect(name).toBeFocused();
    await name.fill('Forest');
    await page.keyboard.press('Enter');
    const forest = library.getByRole('article', { name: 'Forest', exact: true });
    await expect(forest.getByTestId('open-plan')).toBeFocused();
    await press(button('community.editor.delete', forest));
    await expect(library.getByText('Forest', { exact: true })).toBeFocused();
    await expect(button('community.editor.delete')).toHaveAccessibleDescription(
        'Forest ' + t('community.editor.delete_private'),
    );
    await judge(page, 'the question before a route is deleted', { dialog: true, fewest: 1 });
    await press(button('community.editor.delete'));
    await expect(forest).toHaveCount(0);
    await expect(button('community.editor.plans')).toBeFocused();
    await press(button('community.editor.submissions'));
    await expect(button('community.editor.submissions')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(library).toBeHidden();

    await press(page.locator('[data-tool=submit]:visible'));
    const panel = page.getByTestId('submit-route');
    const next = panel.getByTestId('route-next');
    // The map's credits are a `summary`, which Playwright cannot name. The licence is a link in a sentence.
    const steps = { dialog: true, apart: /maplibregl-ctrl-attrib-button|testid=licence/ };
    const step = (key: string) => panel.getByRole('heading', { name: t(key), exact: true });
    await expect(next).toBeVisible();
    await judge(page, 'the cut of the route', steps);
    await press(next);
    await expect(step('community.editor.details')).toBeFocused();
    await expect(panel.getByTestId('publish-step-0')).toHaveAccessibleName(
        `${t('community.editor.choose')} ${t('community.editor.done')}`,
    );
    await expect(panel.getByTestId('publish-step-2')).toHaveAccessibleName('3 ' + t('community.editor.sharing'));
    const title = panel.getByTestId('submission-title');
    await title.fill('');
    await press(next);
    await expect(title).toBeFocused();
    await expect(title).toHaveAttribute('aria-invalid', 'true');
    await expect(title).toHaveAccessibleDescription(t('community.editor.title_missing'));
    await judge(page, 'the details without a title', steps);
    await title.fill('Park');
    await press(panel.locator('.publish-extra summary'));
    await expect(panel.getByRole('group', { name: t('community.editor.months') }).getByRole('checkbox')).toHaveCount(
        12,
    );
    await judge(page, 'the season and the time', steps);
    await press(next);
    await expect(step('community.editor.sharing')).toBeFocused();
    await judge(page, 'what is shared', steps);
    await press(next);
    await expect(step('community.editor.confirm')).toBeFocused();
    await judge(page, 'the confirmation', steps);
    for (const box of ['route-walked', 'route-accepted']) {
        await panel.getByTestId(box).focus();
        await page.keyboard.press('Space');
    }
    await press(next);
    await expect(library.getByText(t('community.editor.sent_note'))).toBeFocused();
});
