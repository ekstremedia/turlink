// A real account saves two camera pictures on a timed file. The catalogue fixture covers both map entry points.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import exifr from 'exifr';
import { metadata } from '../photo-metadata';
import { judge } from './accessibility';
import { administrator } from './administrator';
import { xsrf } from './trips-support';
import { register } from './accounts-support';
import { databaseMissing, psqlConnection, readMarker } from './database';
import { openFinder, openHalf } from './follow-support';
import { steadyGeolocation } from './geolocation';
import { HERE, outings, ROUND, uuid, withoutForecast } from './outings-support';
import { liveMapReady, openPage, showEditing } from './support';

const labels: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string) => labels[key]!;
const jpeg = async (page: Page, gps: boolean, onRoute = false) => {
    const pixels = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 480;
        canvas.height = 360;
        const paint = canvas.getContext('2d')!;
        paint.fillStyle = '#356452';
        paint.fillRect(0, 0, 480, 360);
        return canvas.toDataURL('image/jpeg').split(',')[1]!;
    });
    const tiff = metadata(gps);
    if (onRoute) {
        // Encode the synthetic start as fractional degrees with zero minutes and seconds.
        const data = new DataView(tiff.buffer);
        for (const [offset, value] of [
            [174, HERE.latitude],
            [198, HERE.longitude],
        ] as const) {
            data.setUint32(offset, Math.round(value * 10000), true);
            data.setUint32(offset + 4, 10000, true);
            data.setUint32(offset + 16, 0, true);
        }
    }
    const header = Buffer.from([255, 216, 255, 225, 0, tiff.length + 8, 69, 120, 105, 102, 0, 0]);
    const buffer = Buffer.concat([header, tiff, Buffer.from(pixels, 'base64').subarray(2)]);
    return { name: gps ? 'gps.jpg' : 'time.jpg', mimeType: 'image/jpeg', buffer };
};

test.use({ permissions: ['geolocation'], geolocation: HERE, reducedMotion: 'reduce' });
test.beforeEach(async ({ page, context }) => {
    test.skip(!!databaseMissing(), 'Needs the private browser database.');
    test.setTimeout(90_000);
    await withoutForecast(context);
    await steadyGeolocation(context);
    await register(page, t);
});

test('save from the editor, match by GPS and time and preview the published photo on the map', async ({
    page,
    browser,
    baseURL,
}) => {
    test.skip(!readMarker(), 'Approval needs the suite database.');
    await openPage(page);
    const line = [10, 10.005, 10.01]
        .map((lon, i) => '<trkpt lat="60" lon="' + lon + '"><time>2026-08-03T11:15:0' + i * 3 + 'Z</time></trkpt>')
        .join('');
    await page.locator('#gpx-file').setInputFiles({
        name: 'park.gpx',
        mimeType: 'application/gpx+xml',
        buffer: Buffer.from(
            '<gpx version="1.1" creator="test"><trk><name>Park</name><trkseg>' + line + '</trkseg></trk></gpx>',
        ),
    });
    await showEditing(page);
    const button = page.getByTestId('open-route-photos');
    await button.click();
    await page.getByTestId('plan-title').fill('Park');
    await page.getByTestId('save-plan').click();
    const gallery = page.getByTestId('route-photo-gallery');
    await expect(gallery).toContainText(t('community.photos.private'));
    await gallery.locator('input[type=file]').setInputFiles(await jpeg(page, true));
    await expect(gallery).toContainText(t('community.photos.gps'));
    const image = gallery.locator('.photo-large');
    const url = (await image.getAttribute('src'))!;
    for (const size of ['image', 'thumbnail']) {
        const response = await page.request.get(url.replace(/image$/, size));
        expect(response.ok()).toBe(true);
        expect(response.headers()['content-type']).toBe('image/avif');
        const bytes = await response.body();
        expect(bytes.subarray(4, 12).toString('ascii')).toBe('ftypavif');
        // exifr looks for avif only in the compatible brands. ravif puts it in the major brand.
        // Read the embedded TIFF here. The Rust API tests also parse the full AVIF container.
        const tiff = bytes.indexOf(Buffer.from([0x4d, 0x4d, 0, 0x2a]));
        expect(tiff).toBeGreaterThan(0);
        const gps = await exifr.gps(bytes.subarray(tiff));
        expect(gps!.latitude).toBeCloseTo(60.0005, 6);
        expect(gps!.longitude).toBeCloseTo(10.005, 6);
    }
    const pin = page.getByTestId('route-photo-pin');
    await expect(pin).toHaveCount(0);
    await gallery.locator('.photo-spot button').click();
    await expect(gallery).toBeHidden();
    await expect(pin).toHaveCount(1);
    await expect(pin.locator('img')).toBeVisible();
    await expect(pin.locator('img')).toHaveJSProperty('naturalWidth', 320);
    await pin.click();
    await expect(image).toBeVisible();
    await expect(image).toHaveAttribute('src', url);
    await expect(pin).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(gallery).toBeHidden();
    await button.click();
    await expect(pin).toHaveCount(0);
    await expect(gallery.locator('.photo-grid button')).toHaveCount(1);
    await expect(gallery.locator('.photo-grid button')).toBeVisible();
    await gallery.locator('input[type=file]').setInputFiles(await jpeg(page, false));
    await expect(gallery).toContainText(t('community.photos.time'));
    await expect(gallery.locator('.photo-spot > svg circle')).toHaveCount(1);
    await page.keyboard.press('Escape');

    await page.locator('[data-tool=submit]:visible').click();
    const panel = page.getByTestId('submit-route');
    await panel.getByTestId('route-next').click();
    await panel.getByTestId('route-next').click();
    const photos = panel.locator('.publication-photos input');
    await expect(photos).toHaveCount(2);
    await expect(photos.first()).not.toBeChecked();
    await photos.first().check();
    await panel.getByTestId('route-next').click();
    await expect(panel).toContainText(t('community.photos.confirm_note'));
    await panel.getByTestId('route-walked').check();
    await panel.getByTestId('route-accepted').check();
    const [sent] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/account/contributed-routes') && r.request().method() === 'POST'),
        panel.getByTestId('route-next').click(),
    ]);
    expect(sent.ok()).toBe(true);
    expect(sent.request().postDataJSON().photo_ids).toHaveLength(1);
    const { id } = await sent.json();
    let revision: string;
    const db = psqlConnection(readMarker()!.url);
    try {
        revision = execFileSync('psql', [db.url, '-XqtA', '-v', 'ON_ERROR_STOP=1', '-v', 'route=' + id], {
            env: db.env,
            input: `UPDATE contributed_route_versions SET status='accepted', reviewed_at=now() WHERE route_id=:'route';
                UPDATE contributed_routes SET published_version=latest_version WHERE id=:'route' RETURNING published_version;`,
        })
            .toString()
            .trim();
    } finally {
        db.remove();
    }
    const guest = await browser.newPage({ baseURL });
    await withoutForecast(guest.context());
    try {
        await guest.goto('/kart?r=' + id);
        await liveMapReady(guest);
        const publicGallery = guest.getByTestId('route-photo-gallery');
        const marker = guest.getByTestId('route-photo-marker');
        const thumbnail = marker.locator('img');
        await expect(marker).toHaveCount(1);
        await expect(thumbnail).toBeVisible();
        await expect(thumbnail).toHaveJSProperty('naturalWidth', 320);
        await expect(publicGallery).toBeHidden();
        const path = new URL((await thumbnail.getAttribute('src'))!, guest.url()).pathname;
        expect(path).toMatch(/^\/api\/routes\/photos\/[a-f0-9-]+\/thumbnail$/);
        // A guest can follow the map panel's link and see exactly the approved selection without scripts.
        const reading = await browser.newPage({ baseURL, javaScriptEnabled: false });
        try {
            const link = guest.getByTestId('route-page');
            await expect(link).toHaveAttribute('href', /^\/ruter\/[^/]+-[a-zA-Z0-9]{22}$/);
            await reading.goto((await link.getAttribute('href'))!);
            await expect(reading.locator('.route-gallery img')).toHaveAttribute('src', path);
            await expect(reading.locator('.route-reading .primary')).toHaveAttribute('href', '/kart/?r=' + id);
            await expect(reading.locator('.route-outline')).toHaveJSProperty('naturalWidth', 1008);
        } finally {
            await reading.close();
        }
        await marker.click();
        const full = publicGallery.locator('.photo-large');
        await expect(full).toBeVisible();
        await expect(full).toHaveAttribute('src', path.replace(/thumbnail$/, 'image'));
        await expect(full).toHaveJSProperty('naturalWidth', 480);
        await guest.keyboard.press('Escape');
        await expect(publicGallery).toBeHidden();

        const carousel = guest.getByTestId('photo-carousel');
        await expect(carousel.locator('img')).toHaveAttribute('src', path);
        await expect(carousel.locator('.photo-carousel-frame > button')).toHaveCount(0);
        await expect(guest.getByTestId('open-route-photos')).toHaveCount(0);
        await guest.getByTestId('route-more').click();
        await expect(guest.getByTestId('route-more-login')).toBeVisible();
        await expect(guest.getByTestId('open-route-photos')).toHaveCount(0);
        await guest.keyboard.press('Escape');
        await carousel.locator('.photo-row button').click();
        await expect(publicGallery.locator('.photo-credit time')).toHaveAttribute(
            'datetime',
            '2026-08-03T11:15:03.000Z',
        );
        const credit = publicGallery.locator('.photo-credit a');
        await expect(credit).toHaveAttribute('href', `/ruter/${id}/forfatter?photo=${path.split('/')[4]}`);
        const profile = await browser.newPage({ baseURL });
        await profile.goto((await credit.getAttribute('href'))!);
        await expect(profile.getByTestId('author-photo')).toHaveCount(1);
        await expect(profile.getByTestId('author-photo').locator('img')).toHaveAttribute('src', path);
        await profile.close();
        await publicGallery.getByRole('button', { name: t('community.photos.gallery') }).click();
        await expect(publicGallery.locator('.photo-grid button')).toHaveCount(1);
        await expect(publicGallery.locator('.photo-grid button')).toBeVisible();
        await expect(publicGallery.locator('input[type=file]')).toHaveCount(0);
        await expect(publicGallery.locator('.photo-grid img')).toHaveAttribute('src', path);
        await expect(publicGallery.locator('.photo-grid img')).toHaveJSProperty('naturalWidth', 320);
        await publicGallery.locator('.photo-grid button').click();
        await expect(full).toHaveJSProperty('naturalWidth', 480);
        await expect(publicGallery.locator('.photo-actions .square')).toHaveCount(0);
        await guest.keyboard.press('Escape');
        await expect(publicGallery).toBeHidden();
        await expect(marker).toBeVisible();
        await guest.getByTestId('map-finder-close').click();
        await expect(guest.getByTestId('route-preview')).toHaveCount(0);
        await expect(marker).toHaveCount(0);

        // A later contribution is visible privately on reload until the photo queue approves it.
        const file = await jpeg(page, false);
        const contribute = async () =>
            page.request.post('/account/route-photos/for/route/' + id, {
                headers: { 'X-XSRF-TOKEN': await xsrf(page) },
                data: {
                    revision,
                    public: true,
                    method: 'manual',
                    lat: 60,
                    lon: 10.005,
                    image: file.buffer.toString('base64'),
                },
            });
        const added = await contribute();
        expect(added.status()).toBe(201);
        const photo = await added.json();
        const url = '/api/routes/photos/' + photo.id + '/image';
        expect((await guest.request.get(url)).status()).toBe(404);
        await page.goto('/kart?r=' + id);
        await expect(page.getByTestId('photo-carousel').getByText(t('photos.pending'))).toBeVisible();
        const second = await (await contribute()).json();
        await administrator(guest);
        await guest.goto('/admin/turforslag');
        const reviewThumbnail = guest.locator('table img[src*="' + photo.id + '?size=thumbnail"]');
        await expect(reviewThumbnail).toHaveJSProperty('naturalWidth', 320);
        await reviewThumbnail.click();
        const card = guest.getByRole('dialog');
        await expect(card.locator('.review-photo')).toHaveJSProperty('naturalWidth', 480);
        const host = card.locator('.photo-map-host');
        await expect.poll(() => host.evaluate((node) => node.clientHeight)).toBeGreaterThan(200);
        await expect(card.locator('.photo-map-pin')).toBeInViewport({ ratio: 1 });
        await expect(host.locator('canvas')).toBeInViewport();
        const sender = card.locator('.review-meta a').filter({ hasText: '@' });
        await expect(sender).toHaveAttribute(
            'href',
            new RegExp('^/ruter/' + id + '/forfatter(\\?photo=' + path.split('/')[4] + ')?$'),
        );
        await expect(card.locator('.review-meta strong')).toContainText(
            t('community.photos.distance').replace('{distance}', '').trim(),
        );
        await expect(card.locator('.review-meta a').first()).toHaveAttribute('href', '/kart/?r=' + id);
        const slider = card.getByRole('slider');
        const original = await slider.inputValue();
        await slider.press(Number(original) > 0 ? 'Home' : 'End');
        await expect(card.getByRole('button', { name: t('admin.reviews.save_pin') })).toBeVisible();
        // This fixture runs horizontally through the middle of the fitted map.
        const canvas = card.locator('.photo-map-host canvas');
        const box = (await canvas.boundingBox())!;
        await canvas.click({ position: { x: box.width / 2, y: box.height / 2 + 12 } });
        await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(100);
        await expect.poll(async () => Number(await slider.inputValue())).toBeLessThan(450);
        const corrected = await slider.inputValue();
        // Inspecting empty terrain must leave the chosen distance intact.
        await canvas.click({ position: { x: box.width / 2, y: 12 } });
        await expect(slider).toHaveValue(corrected);
        await expect(card.getByRole('button', { name: t('admin.reviews.save_pin') })).toBeVisible();
        await card.getByRole('button', { name: t('admin.reviews.reset_pin') }).click();
        await expect(slider).toHaveValue(original);
        const reject = card.getByRole('button', { name: t('admin.reviews.reject'), exact: true });
        await reject.click();
        await expect(reject).toBeDisabled();
        await card.getByRole('textbox').fill('Please choose a clearer photo.');
        await expect(reject).toBeEnabled();
        await card.getByRole('button', { name: t('admin.reviews.cancel') }).click();
        await guest.keyboard.press('Escape');
        await expect(card).toHaveCount(0);
        for (const key of [photo.id, second.id]) {
            await guest
                .locator('tbody tr')
                .filter({ has: guest.locator('img[src*="' + key + '"]') })
                .getByRole('checkbox')
                .check();
        }
        await guest.getByRole('button', { name: t('admin.reviews.decline_selected').replace('{count}', '2') }).click();
        await expect(card.locator('.review-picks img')).toHaveCount(2);
        await expect(reject).toBeDisabled();
        await card.getByRole('textbox').fill('Please choose clearer photos.');
        await expect(reject).toBeEnabled();
        await card.getByRole('button', { name: t('admin.reviews.cancel') }).click();
        await guest.getByRole('button', { name: t('admin.reviews.bulk').replace('{count}', '2') }).click();
        await expect(card.locator('.review-picks img')).toHaveCount(2);
        await card.getByRole('button', { name: t('admin.reviews.approve') }).click();
        await expect(reviewThumbnail).toHaveCount(0);
        expect((await guest.request.get(url)).status()).toBe(200);
        expect((await guest.request.get('/api/routes/photos/' + second.id + '/image')).status()).toBe(200);

        // Approving a corrected pin publishes the chosen position on the public line.
        const third = await (await contribute()).json();
        await guest.reload();
        await guest.locator('table img[src*="' + third.id + '?size=thumbnail"]').click();
        await expect(card.locator('.photo-map-pin')).toBeVisible();
        await slider.press('Home');
        await card.getByRole('button', { name: t('admin.reviews.save_pin') }).click();
        await expect(card).toHaveCount(0);
        const published = await (
            await guest.request.get('/api/routes/' + id + '/photos', { params: { revision } })
        ).json();
        expect(published.photos).toContainEqual(
            expect.objectContaining({ id: third.id, lon: 10, lat: 60, method: 'manual' }),
        );
    } finally {
        await guest.close();
    }
});

test('hover a group, browse three thumbnails at a time and open the chosen photo', async ({ page }) => {
    await outings(page);
    const id = uuid(ROUND.n);
    const [lon, lat] = ROUND.line[Math.floor(ROUND.line.length / 2)]!;
    const photos = Array.from({ length: 5 }, (_, i) => ({ id: uuid(201 + i), lon, lat, method: 'gps' }));
    const { buffer, mimeType } = await jpeg(page, false);
    await page.route('**/api/routes/' + id + '/photos?*', (route) => route.fulfill({ json: { photos } }));
    await page.route('**/account/route-photos/for/route/' + id, (route) => route.fulfill({ json: { photos: [] } }));
    await page.route('**/api/routes/photos/*/*', (route) => route.fulfill({ body: buffer, contentType: mimeType }));
    await page.goto('/kart');
    await liveMapReady(page);
    await openFinder(page);
    await page.getByTestId('route-row-' + id).click();

    const carousel = page.getByTestId('photo-carousel');
    const thumbnails = carousel.locator('.photo-row button');
    const previous = carousel.getByRole('button', { name: t('community.photos.previous') });
    const next = carousel.getByRole('button', { name: t('community.photos.next') });
    await expect(thumbnails).toHaveCount(5);
    await expect(previous).toBeDisabled();
    await next.click();
    await expect(previous).toBeEnabled();
    await previous.click();
    await expect(previous).toBeDisabled();
    await expect(carousel.locator('.photo-add')).toHaveCount(0);
    const highlight = page.locator('.photo-highlight img');
    await thumbnails.nth(1).hover();
    await expect(highlight).toHaveAttribute('src', `/api/routes/photos/${photos[1]!.id}/thumbnail`);
    await expect.poll(async () => (await highlight.boundingBox())?.width).toBeGreaterThan(44);
    await next.hover();
    await expect(highlight).toHaveCount(0);
    await thumbnails.first().focus();
    await expect(highlight).toHaveAttribute('src', `/api/routes/photos/${photos[0]!.id}/thumbnail`);
    await thumbnails.nth(1).click();
    const dialog = page.getByTestId('route-photo-gallery');
    await expect(dialog.locator('.photo-large')).toHaveAttribute('src', `/api/routes/photos/${photos[1]!.id}/image`);
    await dialog.getByRole('button', { name: t('community.photos.previous') }).click();
    await expect(dialog.locator('.photo-large')).toHaveAttribute('src', `/api/routes/photos/${photos[0]!.id}/image`);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    const marker = page.getByTestId('route-photo-marker');
    const strip = page.getByTestId('route-photo-strip');
    const choices = strip.getByTestId('route-photo-choice');
    async function shows(first: number) {
        await expect(strip).toBeVisible();
        await expect(choices).toHaveCount(3);
        for (let i = 0; i < 3; i++) {
            const image = choices.nth(i).locator('img');
            await expect(image).toBeVisible();
            await expect(image).toHaveAttribute('src', `/api/routes/photos/${photos[first + i]!.id}/thumbnail`);
        }
    }
    await expect(marker).toHaveCount(1);
    await expect(strip).toBeHidden();
    await marker.hover();
    await shows(0);
    for (const theme of ['light', 'dark']) {
        const colors = await page.evaluate((theme) => {
            document.documentElement.dataset.theme = theme;
            const panel = document.createElement('div');
            panel.style.cssText = 'background: var(--surface); color: var(--ink)';
            document.body.append(panel);
            const { backgroundColor, color } = getComputedStyle(panel);
            panel.remove();
            return { backgroundColor, color };
        }, theme);
        await expect(strip).toHaveCSS('background-color', colors.backgroundColor);
        await expect(strip.getByTestId('route-photo-next')).toHaveCSS('color', colors.color);
    }
    await page.mouse.move(0, 0);
    await expect(strip).toBeHidden();
    await marker.hover();
    await shows(0);
    await strip.getByTestId('route-photo-next').click();
    await shows(1);
    await strip.getByTestId('route-photo-next').click();
    await shows(2);
    await strip.getByTestId('route-photo-previous').click();
    await shows(1);

    await choices.nth(2).click();
    const full = page.getByTestId('route-photo-gallery').locator('.photo-large');
    await expect(full).toBeVisible();
    await expect(full).toHaveAttribute('src', `/api/routes/photos/${photos[3]!.id}/image`);
    await expect(full).toHaveJSProperty('naturalWidth', 480);
    await dialog.locator('.photo-spot button').click();
    const selected = page.getByTestId('route-photo-pin');
    await expect(selected.locator('.route-photo-marker')).toHaveAttribute('data-count', '5');
    await expect(selected.locator('img').first()).toHaveAttribute(
        'src',
        `/api/routes/photos/${photos[3]!.id}/thumbnail`,
    );
});

test('publication requires confirmation in both the finder and the followed route', async ({ page }) => {
    await outings(page);
    const id = uuid(ROUND.n);
    let posts = 0;
    await page.route('**/api/routes/' + id + '/photos?*', (route) => route.fulfill({ json: { photos: [] } }));
    await page.route('**/account/route-photos/for/route/' + id, (route) => {
        if (route.request().method() === 'POST') posts++;
        return route.fulfill({ json: { photos: [] } });
    });
    await page.setViewportSize({ width: 375, height: 760 });
    await page.goto('/kart');
    await liveMapReady(page);
    await openFinder(page);
    await page.getByTestId('route-row-' + id).click();
    for (const follow of [false, true]) {
        if (follow) {
            await page.getByTestId('route-follow').click();
            await openHalf(page, 'route');
            await page.getByTestId('map-follow-name').click();
        }
        async function openGallery() {
            if (!follow) await page.getByTestId('route-more').click();
            await page.getByTestId('open-route-photos').click();
        }
        await openGallery();
        const gallery = page.getByTestId('route-photo-gallery');
        await expect(gallery).toContainText(t('community.photos.public'));
        await gallery.locator('input[type=file]').setInputFiles([await jpeg(page, true, true), await jpeg(page, true)]);
        await expect(gallery).toContainText(t('community.photos.confirm_note'));
        await expect(gallery.locator('.photo-spot')).toContainText(t('community.photos.gps'));
        await expect(gallery.locator('.photo-spot circle')).toBeVisible();
        await expect(gallery.getByRole('slider')).toHaveCount(0);
        await gallery.getByRole('button', { name: t('community.photos.next') }).click();
        await expect(gallery.locator('.photo-spot')).toContainText(t('community.photos.unplaced'));
        await gallery.getByRole('slider').press('End');
        await expect(gallery.locator('.photo-spot circle')).toBeVisible();
        await expect(gallery.getByRole('slider')).toBeVisible();
        await expect(gallery.locator('.photo-actions .primary')).toHaveText(t('community.photos.publish'));
        const position = await gallery.getByRole('slider').inputValue();
        await page.keyboard.press('Escape');
        await expect(gallery).toBeHidden();
        await openGallery();
        await expect(gallery.getByRole('slider')).toHaveValue(position);
        await expect(gallery.locator('.photo-large')).toHaveJSProperty('naturalWidth', 480);
        await expect(gallery.locator('.photo-spot circle')).toBeVisible();
        await gallery.getByRole('button', { name: t('community.photos.previous') }).click();
        await expect(gallery.locator('.photo-spot')).toContainText(t('community.photos.gps'));
        await page.keyboard.press('Escape');
        await expect(gallery).toBeHidden();
        expect(posts).toBe(0);
    }
});

test('review local pictures, move a missing pin and return to the refreshed map after publishing', async ({ page }) => {
    await outings(page);
    const id = uuid(ROUND.n);
    const photos: { id: string; lat: number; lon: number; method: string }[] = [];
    const saved = Promise.withResolvers<void>();
    const file = await jpeg(page, false);
    await page.route('**/api/routes/' + id + '/photos?*', (route) => route.fulfill({ json: { photos: [] } }));
    await page.route('**/account/route-photos/*/*', (route) =>
        route.fulfill({ body: file.buffer, contentType: file.mimeType }),
    );
    await page.route('**/account/route-photos/for/route/' + id, async (route) => {
        if (route.request().method() === 'GET') return route.fulfill({ json: { photos } });
        const { lat, lon, method } = route.request().postDataJSON();
        const photo = { id: uuid(301 + photos.length), review: 'pending', lat, lon, method };
        photos.push(photo);
        await saved.promise;
        await route.fulfill({ status: 201, json: photo });
    });
    await page.goto('/kart');
    await liveMapReady(page);
    await openFinder(page);
    await page.getByTestId('route-row-' + id).click();
    await page.getByTestId('route-more').click();
    await page.getByTestId('open-route-photos').click();
    const gallery = page.getByTestId('route-photo-gallery');
    await gallery.locator('input[type=file]').setInputFiles([file, { ...file, name: 'other.jpg' }]);
    const large = gallery.locator('.photo-large');
    await expect(large).toHaveJSProperty('naturalWidth', 480);
    await expect(large).toHaveAttribute('alt', `Bilde 1 av 2: ${ROUND.name}`);
    const publish = gallery.locator('.photo-actions .primary');
    await expect(publish).toBeDisabled();
    const slider = gallery.getByRole('slider');
    await gallery.locator('.photo-expand').click();
    const map = gallery.locator('.photo-map canvas');
    await expect(map).toBeVisible();
    expect((await map.boundingBox())!.height).toBeGreaterThan(200);
    await expect(gallery.getByRole('button', { name: t('community.photos.publish') })).toBeHidden();
    const terrain = gallery.getByRole('button', { name: t('community.photos.relief') });
    await terrain.click();
    await expect(terrain).toHaveAttribute('aria-pressed', 'false');
    await slider.press('End');
    await expect(gallery.locator('.photo-map-pin')).toBeVisible();
    const end = await slider.inputValue();
    // Both ends of the loop coincide. Pick a point halfway along it to test tapping.
    await slider.click();
    const dot = (await gallery.locator('.photo-map-pin').boundingBox())!;
    await slider.press('Home');
    await page.mouse.click(dot.x + dot.width / 2, dot.y + dot.height / 2);
    await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(Number(end) * 0.4);
    await slider.press('End');
    await gallery.getByRole('button', { name: t('community.editor.done') }).click();
    await expect(map).toHaveCount(0);
    await expect(slider).toHaveValue(end);
    const desktop = page.viewportSize()!;
    await page.setViewportSize({ width: 375, height: 667 });
    await gallery.locator('.photo-expand').click();
    await expect(map).toBeInViewport({ ratio: 1 });
    await expect(slider).toBeInViewport({ ratio: 1 });
    await page.setViewportSize(desktop);
    await slider.press('Home');
    await page.keyboard.press('Escape');
    await expect(map).toHaveCount(0);
    await expect(slider).toHaveValue(end);
    await slider.press('Home');
    await slider.press('ArrowRight');
    await expect(gallery.locator('.photo-spot circle')).toBeVisible();
    await gallery.getByRole('button', { name: t('community.photos.next') }).click();
    await expect(large).toHaveAttribute('alt', `Bilde 2 av 2: ${ROUND.name}`);
    await expect(gallery.locator('.photo-spot circle')).toHaveCount(0);
    await expect(publish).toBeDisabled();
    await slider.press('End');
    await expect(publish).toBeEnabled();
    const clear = gallery.getByRole('button', { name: t('community.photos.clear') });
    expect((await clear.boundingBox())!.y).toBeCloseTo((await publish.boundingBox())!.y, 0);
    await clear.click();
    await expect(publish).toBeDisabled();
    await slider.press('End');
    await gallery.getByRole('button', { name: t('community.photos.previous') }).click();
    await expect(gallery.locator('.photo-spot circle')).toBeVisible();
    expect(photos).toHaveLength(0);
    await gallery.locator('.photo-actions .primary').click();
    await expect(gallery.getByRole('progressbar')).toBeVisible();
    await expect(gallery.locator('.photo-grid, .photo-actions, img')).toHaveCount(0);
    saved.resolve();
    await expect(gallery).toBeHidden();
    expect(photos.map((photo) => photo.method)).toEqual(['manual', 'manual']);
    await expect(page.getByTestId('photo-carousel').locator('img')).toHaveCount(2);
    await expect(page.locator('.photo-anchor.arrives img').first()).toBeVisible();
    await expect(page.getByTestId('photo-carousel').locator('.photo-status')).toHaveCount(2);
    await expect(page.locator('.photo-anchor.arrives img').first()).toHaveAttribute(
        'src',
        /^\/account\/route-photos\//,
    );
});

test('Escape puts away a strip that the pointer opened, and not the route under it', async ({ page }) => {
    await outings(page);
    const id = uuid(ROUND.n);
    const [lon, lat] = ROUND.line[Math.floor(ROUND.line.length / 2)]!;
    const photos = [401, 402].map((n) => ({ id: uuid(n), lon, lat, method: 'gps' }));
    const file = await jpeg(page, false);
    await page.route('**/api/routes/' + id + '/photos?*', (route) => route.fulfill({ json: { photos } }));
    await page.route('**/api/routes/photos/*/*', (route) =>
        route.fulfill({ body: file.buffer, contentType: file.mimeType }),
    );
    await page.goto('/kart');
    await liveMapReady(page);
    await openFinder(page);
    await page.getByTestId('route-row-' + id).click();
    const strip = page.getByTestId('route-photo-strip');
    const group = page.locator('.route-photo-marker[data-count="2"]');
    await expect(group).toBeVisible();
    // The strip opens over the marker, so `hover` would wait for a marker that is covered. The map may still be on its way.
    await expect(async () => {
        const box = (await group.boundingBox())!;
        await page.mouse.move(0, 0);
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await expect(strip).toBeVisible({ timeout: 500 });
    }).toPass();
    expect(await strip.evaluate((one) => one.contains(document.activeElement))).toBe(false);
    await page.keyboard.press('Escape');
    await expect(strip).toHaveCount(0);
    await expect(page.getByTestId('route-preview')).toBeVisible();
    await expect(page).toHaveURL(/[?&]r=/);
});

test('a photo is opened, described, sent and left with the keyboard alone, and every step can be read', async ({
    page,
}) => {
    await outings(page);
    const id = uuid(ROUND.n);
    const spot = (part: number) => {
        const [lon, lat] = ROUND.line[Math.floor(ROUND.line.length * part)]!;
        return { lon, lat, method: 'gps' };
    };
    const seen = { id: uuid(401), ...spot(0.3), description: 'En gapahuk ved et tjern' };
    let own: Record<string, unknown>[] = [{ id: uuid(402), ...spot(0.6), review: 'pending' }];
    const asked: Record<string, unknown>[] = [];
    const file = await jpeg(page, true, true);
    await page.route('**/api/routes/' + id + '/photos?*', (route) => route.fulfill({ json: { photos: [seen] } }));
    for (const address of ['**/api/routes/photos/*/*', '**/account/route-photos/*/*'])
        await page.route(address, (route) => route.fulfill({ body: file.buffer, contentType: file.mimeType }));
    await page.route('**/account/route-photos/' + uuid(402), (route) => {
        const changed = route.request().postDataJSON();
        asked.push(changed);
        own = [{ ...own[0], ...changed }];
        return route.fulfill({ json: own[0] });
    });
    await page.route('**/account/route-photos/for/route/' + id, (route) => {
        if (route.request().method() === 'GET') return route.fulfill({ json: { photos: own } });
        const { description, lat, lon, method } = route.request().postDataJSON();
        asked.push({ description });
        own = [...own, { id: uuid(403), review: 'pending', description, lat, lon, method }];
        return route.fulfill({ status: 201, json: own.at(-1) });
    });
    await page.goto('/kart');
    await liveMapReady(page);
    await openFinder(page);
    await page.getByTestId('route-row-' + id).click();

    const thumbnails = page.getByTestId('photo-carousel').locator('.photo-row button');
    await expect(thumbnails).toHaveCount(2);
    // What is seen on the picture is read with it.
    await expect(thumbnails.first()).toHaveAccessibleName(
        new RegExp('^Bilde 1 av 2: [\\d,]+\\sk?m fra start ' + t('photos.pending') + '$'),
    );
    await expect(thumbnails.nth(1)).toHaveAccessibleName(seen.description);
    const press = async (control: ReturnType<Page['locator']>) => {
        await control.focus();
        await page.keyboard.press('Enter');
    };
    const gallery = page.getByTestId('route-photo-gallery');
    const large = gallery.locator('.photo-large');
    await press(thumbnails.first());
    await expect(large).toHaveAttribute('alt', /^Bilde 1 av 2: [\d,]+\s(k?m) fra start, /);
    await expect(large).toHaveAccessibleName(/^Bilde 1 av 2/);
    await judge(page, 'a photo', { dialog: true });
    await press(gallery.locator('.photo-zoom'));
    await expect(gallery.locator('.photo-zoom')).toHaveAttribute('aria-expanded', 'true');
    await expect(gallery.locator('.photo-zoom')).toBeFocused();
    await page.keyboard.press('Enter');

    await press(gallery.getByRole('button', { name: t('community.photos.change'), exact: true }));
    await expect(gallery.getByRole('heading', { name: t('community.photos.change'), exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    const words = gallery.getByLabel(t('community.photos.describe'));
    await expect(words).toBeFocused();
    await expect(words).toHaveAccessibleDescription(t('community.photos.describe_why'));
    await page.keyboard.type('Ei klopp over myra');
    await judge(page, 'the change of a photo', { dialog: true });
    await press(gallery.getByRole('button', { name: t('community.photos.save'), exact: true }));
    await expect(large).toHaveAccessibleName('Ei klopp over myra');
    await expect(gallery.locator('.photo-nav strong')).toBeFocused();

    await press(gallery.getByRole('button', { name: t('community.photos.gallery') }));
    await expect(gallery.locator('.photo-grid button').first()).toBeFocused();
    await judge(page, 'all the photos', { dialog: true });
    await gallery.locator('input[type=file]').setInputFiles(file);
    await words.fill('Utsikt fra toppen');
    await expect(large).toHaveAccessibleName('Utsikt fra toppen');
    await judge(page, 'a photo that is to be sent', { dialog: true });
    await press(gallery.locator('.photo-actions .primary'));
    await expect(gallery).toBeHidden();
    expect(asked).toEqual([{ description: 'Ei klopp over myra' }, { description: 'Utsikt fra toppen' }]);
    await expect(thumbnails).toHaveCount(3);
    // Back on the photo the gallery was opened from, wherever the new one puts it.
    await expect(thumbnails.and(page.locator(':focus'))).toHaveAccessibleName(/^Ei klopp over myra/);

    await press(thumbnails.nth(1));
    await expect(large).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(gallery).toBeHidden();
    await expect(thumbnails.nth(1)).toBeFocused();
});
