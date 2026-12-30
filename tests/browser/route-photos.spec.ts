// A real account saves two camera pictures on a timed file. The catalogue fixture covers both map entry points.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import exifr from 'exifr';
import { metadata } from '../photo-metadata';
import { register } from './accounts-support';
import { databaseMissing, psqlConnection, readMarker } from './database';
import { openFinder, openHalf } from './follow-support';
import { steadyGeolocation } from './geolocation';
import { HERE, outings, ROUND, uuid } from './outings-support';
import { liveMapReady, openPage, showEditing } from './support';

const labels: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string) => labels[key]!;
const jpeg = async (page: Page, gps: boolean) => {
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
    const header = Buffer.from([255, 216, 255, 225, 0, tiff.length + 8, 69, 120, 105, 102, 0, 0]);
    const buffer = Buffer.concat([header, tiff, Buffer.from(pixels, 'base64').subarray(2)]);
    return { name: gps ? 'gps.jpg' : 'time.jpg', mimeType: 'image/jpeg', buffer };
};

test.use({ permissions: ['geolocation'], geolocation: HERE, reducedMotion: 'reduce' });
test.beforeEach(async ({ page, context }) => {
    test.skip(!!databaseMissing(), 'Needs the private browser database.');
    test.setTimeout(90_000);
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
    const db = psqlConnection(readMarker()!.url);
    try {
        execFileSync('psql', [db.url, '-Xq', '-v', 'ON_ERROR_STOP=1', '-v', 'route=' + id], {
            env: db.env,
            input: `UPDATE contributed_route_versions SET status='accepted', reviewed_at=now() WHERE route_id=:'route';
                UPDATE contributed_routes SET published_version=latest_version WHERE id=:'route';`,
        });
    } finally {
        db.remove();
    }
    const guest = await browser.newPage({ baseURL });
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
        await marker.click();
        const full = publicGallery.locator('.photo-large');
        await expect(full).toBeVisible();
        await expect(full).toHaveAttribute('src', path.replace(/thumbnail$/, 'image'));
        await expect(full).toHaveJSProperty('naturalWidth', 480);
        await guest.keyboard.press('Escape');
        await expect(publicGallery).toBeHidden();

        await guest.getByTestId('open-route-photos').click();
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
        await guest.getByTestId('route-back').click();
        await expect(guest.getByTestId('route-preview')).toHaveCount(0);
        await expect(marker).toHaveCount(0);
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
        await page.getByTestId('open-route-photos').click();
        const gallery = page.getByTestId('route-photo-gallery');
        await expect(gallery).toContainText(t('community.photos.public'));
        await gallery.locator('input[type=file]').setInputFiles(await jpeg(page, true));
        await expect(gallery).toContainText(t('community.photos.confirm_note'));
        await expect(gallery.locator('.photo-actions .primary')).toHaveText(t('community.photos.publish'));
        await page.keyboard.press('Escape');
        await expect(gallery).toBeHidden();
        expect(posts).toBe(0);
    }
});
