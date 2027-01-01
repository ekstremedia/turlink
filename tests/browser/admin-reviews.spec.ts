import { proposal, submit } from './review-support';
// A real private proposal and the panel that reviews it. The author's own copy stays separate.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { encodeRouteId } from '../../resources/js/map/view-link';
import { liveMapReady, metres, type Place } from './support';
import { register } from './accounts-support';
import { axeViolations, judge, reach } from './accessibility';
import { administrator } from './administrator';
import { databaseMissing, psqlConnection, readMarker } from './database';
import { xsrf } from './trips-support';
import { withoutForecast } from './outings-support';

test.beforeEach(({ context }) => withoutForecast(context));

const labels: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string) => labels[key]!;

/** MapLibre returns features in transparent layers too. Count only visible strokes, never the start dot. */
const pathWidth = (page: Page, id: string) =>
    page.evaluate((route) => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
        const map = host[Symbol.for('turlink.live-map')].map;
        let width = 0;
        for (const { properties, layer } of map.queryRenderedFeatures()) {
            if (properties.route !== route || layer.type !== 'line') continue;
            const paint = layer.paint;
            if ((paint['line-layer-opacity'] ?? 1) > 0 && (paint['line-opacity'] ?? 1) > 0)
                width = Math.max(width, paint['line-width']);
        }
        return width;
    }, id);

/** Both the pin dialog and the route's place list should leave the same route selected at the chosen point. */
async function centredOnPlace(page: Page, place: Place, title: string) {
    await expect(page.getByTestId('route-place-dialog')).toBeHidden();
    await expect
        .poll(async () => {
            const camera = await page.getByTestId('map-canvas').evaluate((element) => {
                const live = (element as any)[Symbol.for('turlink.live-map')];
                return live.map.isMoving() ? null : live.camera();
            });
            return camera && camera.zoom >= 16 && metres(camera, place) < 1;
        })
        .toBe(true);
    await expect(page.getByTestId('route-preview-title')).toHaveText(title);
}

/** Follow the published elevation profile with the pointer, then reach its final 18 m point by keyboard. */
async function inspectProfile(page: Page) {
    const handle = page.getByTestId('route-profile-handle');
    const point = page.getByTestId('route-profile-point');
    const readout = page.getByTestId('route-profile-readout');
    await expect(handle).toHaveAttribute('type', 'range');
    await handle.scrollIntoViewIfNeeded();
    const { width, height } = (await handle.boundingBox())!;
    await handle.hover({ position: { x: 2, y: height / 2 } });
    await expect(point).toBeInViewport();
    await expect(readout).toContainText(/\d/);
    const first = (await point.boundingBox())!;
    const text = await readout.innerText();
    await handle.hover({ position: { x: width - 2, y: height / 2 } });
    await expect(readout).not.toHaveText(text);
    await expect
        .poll(async () => {
            const last = await point.boundingBox();
            return last ? Math.hypot(last.x - first.x, last.y - first.y) : 0;
        })
        .toBeGreaterThan(10);
    await page.mouse.move(0, 0);
    await expect(point).toBeHidden();
    await handle.focus();
    await expect(point).toBeVisible();
    await handle.press('Home');
    await expect(readout).toContainText(/\b20\s*m\b/);
    await handle.press('End');
    await expect(readout).toContainText(/\b18\s*m\b/);
    await handle.press('Tab');
    await expect(point).toBeHidden();
}

/**
 * `judge` for the dialog of a route. Its map has the credits behind MapLibre's own button: a `summary`, which Playwright's
 * snapshot cannot name (its name is read from the element), and of 24 px, which is what WCAG 2.5.8 asks for.
 */
async function judgeRoute(page: Page, where: string) {
    const credits = page.locator('dialog[open] .maplibregl-ctrl-attrib-button');
    await expect(credits).toHaveAccessibleName(/\S/);
    await judge(page, where, { dialog: true, fewest: 7, apart: /maplibregl-ctrl-attrib-button/ });
}

test('review without heights has a visible slider and asks for a reason only when declining', async ({ page }) => {
    test.skip(!!databaseMissing() || !readMarker(), 'The admin test needs the suite database.');
    const { username } = await administrator(page);
    const title = 'Dalstien ' + username;
    const id = await submit(page, title, false, false);
    await page.goto('/admin/turforslag?q=' + username);
    await page.getByRole('button', { name: title }).click();
    const dialog = page.getByRole('dialog');
    const slider = dialog.getByTestId('review-scrub');
    await expect(slider).toBeEnabled();
    await expect(dialog).not.toContainText(t('map.profile.waiting'));
    await expect(dialog.getByTestId('review-distance')).toBeVisible();
    await expect(dialog.getByTestId('review-distance')).toContainText('km');
    await slider.press('End');
    await expect(slider).toHaveValue('2');
    const lastPoint = t('admin.reviews.point').replace('{n}', '3').replace('{count}', '3');
    await expect(dialog.getByTestId('review-inspection')).toContainText(lastPoint);
    await expect(slider).toHaveAttribute('aria-valuetext', new RegExp(lastPoint));
    const box = (await slider.boundingBox())!;
    await slider.click({ position: { x: box.width / 2, y: box.height / 2 } });
    await expect(slider).toHaveValue('1');
    const field = dialog.getByRole('textbox', { name: t('admin.reviews.reason') });
    const reject = dialog.getByRole('button', { name: t('admin.reviews.reject'), exact: true });
    await expect(dialog.locator('textarea')).toHaveCount(0);
    await reject.click();
    await expect(field).toBeFocused();
    await field.fill('   ');
    await expect(reject).toBeDisabled();
    await field.fill('Comment to cancel');
    await dialog.getByRole('button', { name: t('admin.reviews.cancel') }).click();
    await expect(reject).toBeFocused();
    await page.setViewportSize({ width: 375, height: 720 });
    await reject.click();
    await expect(field).toHaveValue('');
    await expect(field).toHaveAttribute('maxlength', '1000');
    await expect(reject).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth)).toBe(true);
    await field.fill('Please check this turn.');
    await reject.click();
    await expect(dialog).not.toBeVisible();
    const submission = await page.request.get('/account/contributed-routes/' + id);
    expect((await submission.json()).status).toBe('rejected');
});

test('the queue and its dialogs by keyboard, judged in both themes', async ({ page }) => {
    test.skip(!!databaseMissing() || !readMarker(), 'The admin test needs the suite database.');
    test.setTimeout(90_000);
    // Colours change at once when the theme does: the contrast check would otherwise read them halfway.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const { username } = await administrator(page);
    const title = 'Lyngstien ' + username;
    await submit(page, title, false, false);
    await page.goto('/admin/turforslag?q=' + username);
    const box = page.getByRole('checkbox', { name: new RegExp(title) });
    // Two versions of one route have the same title: the name says which, whose and when.
    await expect(box).toHaveAccessibleName(new RegExp('@' + username));
    await box.press('Space');
    await judge(page, 'the queue with one ticked');
    await page.getByRole('button', { name: t('admin.reviews.bulk').replace('{count}', '1') }).press('Enter');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(title);
    await judge(page, 'approving several', { dialog: true, fewest: 1 });
    await page.keyboard.press('Escape');
    // At once, as quick fingers do: the dialog that closes does not take the next one with it.
    await page.getByRole('button', { name: title, exact: true }).press('Enter');
    await expect(dialog.getByTestId('review-scrub')).toBeEnabled();
    await expect(dialog.getByTestId('trip-play')).toBeEnabled();
    await judgeRoute(page, 'a route under review');
    const reject = dialog.getByRole('button', { name: t('admin.reviews.reject'), exact: true });
    await reject.press('Enter');
    await dialog.getByRole('textbox', { name: t('admin.reviews.reason') }).fill('Please check this turn.');
    await judgeRoute(page, 'declining it');
    await reject.press('Enter');
    await expect(page.getByRole('status').filter({ hasText: t('admin.reviews.done.reject') })).toBeVisible();
    // The row it was opened from is gone: on to the choice of what to see.
    await expect(page.locator('tbody tr')).toHaveCount(0);
    await expect(page.getByLabel(t('admin.reviews.status'), { exact: true })).toBeFocused();
});

test('no name in the queue is broken in the middle on a narrow phone', async ({ page }) => {
    test.skip(!!databaseMissing() || !readMarker(), 'The admin test needs the suite database.');
    const { username } = await administrator(page);
    const title = 'Gravdalsrunden';
    await submit(page, title, false, false);
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/es/admin/turforslag?q=' + username);
    const row = page.locator('tbody tr').filter({ hasText: title });
    for (const part of ['.review-caption > span', '.review-version'])
        expect(
            await row.locator(part).evaluate((element) => {
                const words = document.createRange();
                words.selectNodeContents(element);
                return words.getClientRects().length;
            }),
            part,
        ).toBe(1);
});

test('select a known route directly, find the approval and open its editor or add its author', async ({
    page,
    browser,
    baseURL,
}) => {
    test.skip(!!databaseMissing() || !readMarker(), 'The admin test needs the suite database.');
    test.setTimeout(90_000);
    const { username } = await administrator(page);
    await page.goto('/profil');
    await page.getByTestId('profile-gravatar').click();
    const initial = page.getByRole('dialog', { name: t('account.gravatar.title') });
    await expect(initial).toBeVisible();
    await expect(initial.getByRole('button', { name: t('account.gravatar.use') })).toHaveCount(0);
    await expect(initial).toContainText(t('account.gravatar.disabled'));
    await page.keyboard.press('Escape');
    // Use a local picture for the browser journey. Importing the pixels is covered with a fake HTTP service in Rust.
    const db = psqlConnection(readMarker()!.url);
    try {
        const png = readFileSync('public/icons/gpx-192.png').toString('hex');
        execFileSync('psql', [db.url, '-Xq', '-v', 'ON_ERROR_STOP=1', '-v', 'owner=' + username], {
            env: db.env,
            input: `UPDATE users SET email_verified_at=now() WHERE username=:'owner';
                INSERT INTO user_gravatars (user_id,png,opted_in_at)
                SELECT id,decode('${png}','hex'),now() FROM users WHERE username=:'owner'`,
        });
    } finally {
        db.remove();
    }
    const title = 'Bekkestien ' + username;
    const id = await submit(page, title, true);
    await page.goto('/admin/turforslag?q=' + username);
    const row = page.locator('tbody tr').filter({ hasText: title });
    await row.getByRole('checkbox').check();
    await expect(row).toContainText(t('admin.reviews.state.pending'));
    await page.getByRole('button', { name: t('admin.reviews.bulk').replace('{count}', '1') }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(t('admin.reviews.direct'));
    await dialog.getByRole('button', { name: t('admin.reviews.approve') }).click();
    await expect(page.getByText(t('admin.reviews.done.approve'), { exact: true })).toBeVisible();
    await page.getByRole('button', { name: t('admin.reviews.see_approved') }).click();
    await expect(page.getByLabel(t('admin.reviews.status'), { exact: true })).toHaveValue('accepted');
    await expect(row.locator('.review-approval')).toContainText('@' + username);
    await expect(row).toContainText(t('admin.reviews.state.accepted'));
    await expect(row.getByRole('checkbox')).toHaveCount(0);
    await page.goto('/kart?r=' + id);
    await liveMapReady(page);
    const picture = page.getByTestId('route-author').locator('img');
    await expect(picture).toBeVisible();
    await expect(picture).toHaveAttribute('src', /^\/avatars\/[a-f0-9-]+$/);
    await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    const address = await picture.getAttribute('src');
    await page.getByTestId('route-more').click();
    const link = page.getByTestId('route-admin');
    await expect(link).toHaveAttribute('href', '/admin/turforslag?route=' + id);
    await expect(page.getByTestId('route-friend')).toHaveCount(0);
    await page.goto((await link.getAttribute('href'))!);
    await expect(dialog).toContainText(title);
    await expect(dialog).toContainText(t('admin.reviews.approved_by').replace('{name}', '@' + username));
    await dialog.getByRole('link', { name: t('admin.reviews.edit') }).click();
    await page.getByTestId('publish-step-1').click();
    await expect(page.getByTestId('submission-title')).toHaveValue(title);

    const visitor = await browser.newPage({ baseURL });
    await withoutForecast(visitor.context());
    try {
        await register(visitor, t);
        await visitor.goto('/kart?r=' + id);
        await liveMapReady(visitor);
        await expect(visitor.getByTestId('route-author')).toContainText(username);
        await visitor.getByTestId('route-more').click();
        await expect(visitor.getByTestId('route-friend')).toBeVisible();
        await expect(visitor.getByTestId('route-admin')).toHaveCount(0);
        await visitor.keyboard.press('Escape');
        await expect(visitor.getByTestId('route-friend')).toBeHidden();
        await expect(visitor.getByTestId('route-author').locator('img')).toHaveAttribute('src', address!);
        await page.goto('/profil');
        await expect(page.locator('.me-avatar img')).toHaveAttribute('src', address!);
        await page.getByTestId('profile-gravatar').click();
        await dialog.getByRole('button', { name: t('account.gravatar.remove') }).click();
        await expect(dialog).not.toBeVisible();
        await expect(page.locator('.me-avatar img')).toHaveCount(0);
        await page.reload();
        await page.getByTestId('profile-gravatar').click();
        const enable = dialog.getByRole('button', { name: t('account.gravatar.use') });
        await expect(dialog).toBeVisible();
        expect((await visitor.request.get(address!)).status()).toBe(404);
        await visitor.reload();
        await liveMapReady(visitor);
        await expect(visitor.locator('.walker-avatar')).toHaveText(username[0]!.toUpperCase());
        // The operator disabled lookups. Existing photos remain removable.
        await expect(enable).toHaveCount(0);
        await expect(dialog).toContainText(t('account.gravatar.disabled'));
        await expect(dialog).toHaveAccessibleName(t('account.gravatar.title'));
        await page.keyboard.press('Escape');
        await visitor.getByTestId('route-more').click();
        await visitor.getByTestId('route-friend').click();
        const field = visitor.getByTestId('friends-add-field');
        await expect(field).toHaveValue(username);
        await visitor.getByTestId('friends-add').click();
        await expect(field).toHaveValue('');
    } finally {
        await visitor.close();
    }
});

test('inspect the map and notes, then approve the checked row from the list', async ({ page, browser, baseURL }) => {
    test.skip(!!databaseMissing() || !readMarker(), 'The admin test needs the suite database.');
    test.setTimeout(90_000);
    const sender = await browser.newPage({ baseURL });
    await withoutForecast(sender.context());
    const reader = await browser.newPage({ baseURL, hasTouch: true });
    await withoutForecast(reader.context());
    try {
        const handle = await register(sender, t);
        const title = `Granlia ${handle}`;
        const id = await submit(sender, title);
        await administrator(page);
        await page.getByRole('link', { name: new RegExp(t('admin.nav.reviews')) }).click();
        await page.getByRole('searchbox').fill(handle);
        await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe(handle);
        await expect(page.locator('tbody tr')).toHaveCount(1);
        const checkbox = page.locator('tbody input[type=checkbox]').first();
        await expect(checkbox).toBeEnabled();
        await checkbox.check();
        const publish = page.getByRole('button', { name: t('admin.reviews.bulk').replace('{count}', '1') });
        await publish.click();
        const confirm = page.getByRole('dialog');
        await expect(confirm).toContainText(title);
        await expect(confirm).toContainText(t('admin.reviews.version').replace('{n}', '1'));
        await expect(confirm).toContainText('@' + handle);
        await expect(confirm).toContainText(t('admin.reviews.direct'));
        await confirm.getByRole('button', { name: t('admin.reviews.cancel') }).click();
        await page.getByTestId('review-clear').click();
        await expect(checkbox).not.toBeChecked();
        await page.setViewportSize({ width: 1280, height: 920 });
        await page.getByRole('button', { name: title, exact: true }).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog.getByTestId('plan-preview')).toBeVisible();
        await expect(dialog.getByTestId('map-profile')).toBeVisible();
        await expect(dialog).toContainText('Visible in preview');
        await expect(dialog.getByTestId('trip-play')).toBeEnabled();
        expect(await dialog.evaluate((node) => node.scrollHeight <= node.clientHeight + 1)).toBe(true);
        const pin = dialog.getByTestId('review-pin');
        const place = dialog.getByTestId('review-place');
        // This off-centre pin moves if the viewer fits before the dialog has its final dimensions.
        const offset = () =>
            pin.evaluate((button) => {
                const marker = button.getBoundingClientRect();
                const map = button.closest('.review-canvas')!.getBoundingClientRect();
                return Math.round(
                    Math.hypot(
                        marker.x + marker.width / 2 - map.x - map.width / 2,
                        marker.y + marker.height / 2 - map.y - map.height / 2,
                    ),
                );
            });
        await expect(pin).toBeVisible();
        // Exercise the same resize as when the playback row finishes laying out below the map.
        await page.setViewportSize({ width: 1280, height: 720 });
        const map = dialog.locator('canvas.maplibregl-canvas');
        await expect
            .poll(() => map.evaluate((el) => Math.abs(el.clientHeight - el.closest('.review-map')!.clientHeight)))
            .toBeLessThan(2);
        const initial = await offset();
        await dialog.getByTestId('review-fit').click();
        await expect.poll(offset).toBeGreaterThan(10);
        expect(Math.abs((await offset()) - initial)).toBeLessThan(2);
        // A map click selects the nearest submitted point without touching the source recording.
        await map.click({ position: { x: 570, y: 70 } });
        await expect(dialog.getByTestId('review-scrub')).toHaveValue('2');
        const terrain = dialog.getByTestId('review-3d');
        await terrain.click();
        await expect(terrain).toHaveAttribute('aria-pressed', 'true');
        await terrain.click();
        await expect(terrain).toHaveAttribute('aria-pressed', 'false');
        await dialog.getByTestId('review-zoom-in').click();
        await dialog.getByTestId('review-zoom-out').click();
        await dialog.getByTestId('review-fit').click();
        await dialog.getByTestId('trip-play').click();
        await expect(dialog.getByTestId('trip-play')).toHaveAttribute('data-state', 'playing');
        await dialog.getByTestId('trip-play').click();
        await expect(dialog.getByTestId('trip-play')).toHaveAttribute('data-state', 'idle');
        const scrub = dialog.getByTestId('review-scrub');
        await scrub.press('End');
        await expect(dialog.getByTestId('review-inspection')).toContainText('18');
        await place.click();
        await expect(dialog.getByTestId('review-inspection')).toContainText('North');
        await expect(dialog.getByTestId('review-inspection')).toContainText('26');
        await expect(pin).toHaveAttribute('aria-pressed', 'true');
        await expect.poll(offset).toBeLessThan(2);
        const canvas = (await map.boundingBox())!;
        await page.mouse.move(canvas.x + 80, canvas.y + 90);
        await page.mouse.down();
        await page.mouse.move(canvas.x + 160, canvas.y + 90, { steps: 8 });
        await page.mouse.up();
        await expect.poll(offset).toBeGreaterThan(40);
        await place.click();
        await expect.poll(offset).toBeLessThan(2);
        // Its name is the words on it, with the kind and the note.
        await expect(place).toHaveAccessibleName(/North/);
        await expect(place).toHaveAccessibleDescription(t('admin.reviews.show_place').replace('{name}', 'North'));
        await scrub.press('Home');
        await expect(pin).toHaveAttribute('aria-pressed', 'false');
        await dialog.getByTestId('review-fit').click();
        await pin.click({ timeout: 5000 });
        await expect(place).toHaveAttribute('aria-pressed', 'true');
        await expect.poll(offset).toBeLessThan(2);
        await expect(dialog.getByRole('button', { name: t('admin.reviews.reject') })).toBeEnabled();
        await expect(dialog.getByRole('button', { name: t('admin.reviews.approve') })).toBeEnabled();
        await page.keyboard.press('Escape');
        await checkbox.check();
        await page.getByRole('button', { name: t('admin.reviews.bulk').replace('{count}', '1') }).click();
        await dialog.getByRole('button', { name: t('admin.reviews.approve') }).click();
        await expect(page.locator('tbody tr')).toHaveCount(0);
        await expect(page.getByText(t('admin.reviews.done.approve'), { exact: true })).toBeVisible();
        await expect(page.getByRole('link', { name: t('admin.reviews.open_map') })).toHaveAttribute(
            'href',
            '/kart/?r=' + id,
        );
        const saved = await sender.request.get(`/account/contributed-routes/${id}`);
        expect((await saved.json()).status).toBe('accepted');
        await page.setViewportSize({ width: 375, height: 720 });
        await page.getByLabel(t('admin.reviews.status'), { exact: true }).selectOption('accepted');
        await expect(page.getByRole('button', { name: title })).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

        await page.getByRole('button', { name: title }).click();
        const remove = dialog.getByRole('button', { name: t('admin.reviews.remove') });
        await remove.click();
        await expect(dialog.getByRole('textbox', { name: t('admin.reviews.reason') })).toBeFocused();
        await expect(remove).toBeDisabled();
        await dialog.getByRole('button', { name: t('admin.reviews.cancel') }).click();
        await expect(remove).toBeFocused();
        await expect(dialog.getByRole('button', { name: t('admin.reviews.copy') })).toBeVisible();
        await dialog.getByRole('button', { name: t('admin.reviews.copy') }).click();
        await expect(page).toHaveURL(/\/rediger-kart/);
        const adminPlans = await (await page.request.get('/account/route-plans')).json();
        expect(adminPlans.plans).toHaveLength(1);
        await page.goto('/admin/logg');
        const action = page
            .locator('tbody tr')
            .filter({ hasText: title })
            .filter({ hasText: t('admin.action.approve_route') });
        await action.getByTestId('log-route').click();
        await expect(dialog).toContainText('Visible in preview');
        await expect(dialog).toContainText(t('admin.reviews.version').replace('{n}', '1'));
        await expect(dialog.getByTestId('review-fit')).toBeVisible();
        await expect(dialog.getByRole('button', { name: t('admin.reviews.approve') })).toHaveCount(0);
        await page.keyboard.press('Escape');

        // A guest discovers the approved snapshot by name without a direct link or sign-in.
        await reader.goto('/kart#14/60.001/10.001');
        await liveMapReady(reader);
        await reader.getByTestId('map-find').click();
        const result = reader.getByTestId('route-results').getByRole('button').filter({ hasText: title });
        await expect(result).toBeVisible();
        // The browser database has no imported catalogue. The approved path should still draw and highlight.
        const width = () => pathWidth(reader, id);
        await expect.poll(width, { message: 'the route is drawn before its row is pressed' }).toBeGreaterThan(0);
        const thin = await width();
        await result.hover();
        await expect.poll(width).toBeGreaterThan(thin);
        await reader.getByTestId('route-search').hover();
        await expect.poll(width).toBe(thin);
        const searched = reader.waitForResponse(
            (r) => r.url().endsWith('/api/routes/search') && r.request().postDataJSON().text === title,
        );
        await reader.getByTestId('route-search').fill(title);
        expect((await searched).ok()).toBe(true);
        await expect(result).toBeVisible();
        await result.click();
        const preview = reader.getByTestId('route-preview');
        await expect(preview).toContainText(t('routes.community.anonymous'));
        await expect(preview.getByTestId('route-author-open')).toHaveCount(0);
        await expect(preview.getByTestId('route-author').getByRole('button')).toHaveCount(0);
        await expect(preview).toContainText('Visible in preview');

        // A second walker sees the actual catalogue response. No route or account request is stubbed.
        await reader.setViewportSize({ width: 390, height: 844 });
        const visitor = await register(reader, t);
        const address = `/kart#14/60.001/10.001&r=${encodeRouteId(id)}`;
        // Exported GPX files hold the address from before the map moved, which must go on opening the route.
        await reader.goto(`/kart?r=${id}`);
        await liveMapReady(reader);
        await expect(preview).toContainText('Synthetic review text');
        await expect(preview).toContainText('Visible in preview');
        await expect(preview.getByTestId('route-author')).toContainText(t('routes.preview.walker'));
        await reader.getByTestId('route-profile-handle').tap({ position: { x: 80, y: 20 } });
        await expect(reader.getByTestId('route-profile-point')).toBeInViewport();
        await reader.getByTestId('route-places-toggle').tap();
        await expect(reader.getByTestId('route-profile-point')).toBeHidden();
        await reader.getByTestId('route-place-open').tap();
        const publicPlace = reader.getByTestId('route-place-dialog');
        await expect(publicPlace).toContainText('North');
        await expect(publicPlace).toContainText('Visible in preview');
        await expect(publicPlace.getByTestId('route-place-zoom')).toBeInViewport({ ratio: 1 });
        await reader.keyboard.press('Escape');
        await expect(publicPlace).toBeHidden();
        await reader.getByTestId('route-report-open').click();
        const report = reader.getByTestId('route-report-dialog');
        await expect(report).toBeInViewport({ ratio: 1 });
        expect(await report.boundingBox()).toMatchObject({ x: 0, y: 0, width: 390, height: 844 });
        await expect(report.getByTestId('route-report-submit')).toBeInViewport({ ratio: 1 });
        // The date is several stops in one field.
        const apart = /maplibregl-ctrl-attrib-button|route-report-observed/;
        await judge(reader, 'reporting on a route', { dialog: true, apart });
        await reader.getByTestId('route-report-submit').press('Enter');
        await expect(reader.getByTestId('route-report-message')).toBeFocused();
        await expect(reader.getByTestId('route-report-message')).toHaveAccessibleDescription(
            t('routes.community.message_missing'),
        );
        await reader.getByTestId('route-report-category').selectOption('danger');
        const reportMap = report.locator('canvas.maplibregl-canvas');
        const audience = report.getByRole('group', { name: t('routes.community.audience') });
        await expect(audience).toBeVisible();
        const choices = (await audience.boundingBox())!;
        await expect(reportMap).toBeVisible();
        expect((await reportMap.boundingBox())!.y).toBeGreaterThan(choices.y + choices.height);
        await reportMap.click({ position: { x: 100, y: 120 } });
        await expect(report.locator('.photo-map-pin')).toBeVisible();
        await reportMap.press('ArrowRight');
        await reportMap.press('Enter');
        await expect(reader.getByRole('button', { name: t('routes.community.unpin') })).toBeVisible();
        const note = 'The footbridge is closed';
        await reader.getByTestId('route-report-message').fill(note);
        await reader.keyboard.press('Escape');
        await expect(report).toBeHidden();
        await reader.getByTestId('route-messages').getByTestId('route-report-open').click();
        await expect(reader.getByTestId('route-report-message')).toHaveValue(note);
        await expect(report.locator('.photo-map-pin')).toBeVisible();
        await reader.getByTestId('route-report-photos').setInputFiles({
            name: 'synthetic.png',
            mimeType: 'image/png',
            buffer: await reportMap.screenshot(),
        });
        await expect(report.locator('.report-thumbs img')).toBeVisible();
        await reader.getByTestId('route-report-submit').click();
        await expect(reader.getByTestId('route-report-sent')).toBeVisible();
        await page.goto('/admin/turforslag');
        await page.getByRole('searchbox').fill(visitor);
        await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe(visitor);
        await expect(page.locator('tbody tr')).toHaveCount(1);
        await page.getByRole('button', { name: t('admin.reviews.category.danger'), exact: true }).click();
        await expect(dialog).toContainText(note);
        await expect(dialog.locator('.report-photos img')).toBeVisible();
        await dialog.locator('#report-reply').fill('Takk for meldingen');
        await expect(dialog.getByTestId('plan-preview')).toBeVisible();
        await expect(dialog.locator('.plan-place')).toHaveCount(1);
        await dialog.getByRole('button', { name: t('admin.reviews.approve') }).click();
        await expect(dialog).toHaveCount(0);
        await reader.goto('/rediger-kart');
        await reader.goto(address);
        await expect(preview).toContainText(note);
        await expect(reader.locator('.walker-pin')).toHaveCount(2);
        await reader.getByTestId('route-report-marker').press('Enter');
        const publishedReport = reader.locator('dialog.report-detail');
        await expect(publishedReport).toContainText(note);
        await publishedReport.locator('.report-photos button').click();
        await expect(publishedReport.locator('.report-photos > img')).toBeVisible();
        await reader.keyboard.press('Escape');
        await reader.getByTestId('route-more').click();
        await reader.getByTestId('route-copy').click();
        await expect(reader.getByTestId('add-place')).toBeVisible();
        const plans = (await (await reader.request.get('/account/route-plans')).json()).plans;
        expect(plans).toHaveLength(1);
        expect(plans[0].source).toBe('copy');
        const own = await (await reader.request.get(`/account/route-plans/${plans[0].id}`)).json();
        expect(own.route.credit.id).toBe(id);
        expect(own.route.places[0].note).toBe('Visible in preview');
        expect((await (await sender.request.get('/account/route-plans')).json()).plans).toEqual([]);
    } finally {
        await reader.close();
        await sender.close();
    }
});

test('compare a second walker’s corrections to the published route before and after approval', async ({
    page,
    browser,
    baseURL,
}) => {
    test.skip(!!databaseMissing() || !readMarker(), 'The admin test needs the suite database.');
    test.setTimeout(90_000);
    const { username } = await administrator(page);
    const title = 'Brook ' + username;
    const id = await submit(page, title, true);
    await page.goto('/admin/turforslag?q=' + username);
    const dialog = page.getByRole('dialog');
    const approve = async () => {
        await dialog.getByRole('button', { name: t('admin.reviews.approve') }).click();
        await expect(page.getByText(t('admin.reviews.done.approve'), { exact: true })).toBeVisible();
    };
    await page.getByRole('button', { name: title, exact: true }).click();
    await expect(dialog.getByTestId('plan-preview')).toBeVisible();
    await expect(dialog.getByTestId('review-compare')).toHaveCount(0);
    await approve();

    // These first publications fall between the two versions of Brook. A correction must not bump it to the top.
    const newer = 'Pines ' + username;
    const anonymous = 'Meadow ' + username;
    await submit(page, newer, true);
    await submit(page, anonymous);
    await page.goto('/admin/turforslag?q=' + username);
    for (const name of [newer, anonymous]) {
        await page.locator('tbody tr').filter({ hasText: name }).getByRole('checkbox').check();
    }
    await page.getByRole('button', { name: t('admin.reviews.bulk').replace('{count}', '2') }).click();
    await dialog.getByRole('button', { name: t('admin.reviews.approve') }).click();
    await expect(page.getByText(t('admin.reviews.done.approve'), { exact: true })).toBeVisible();

    const editor = await browser.newPage({ baseURL });
    await withoutForecast(editor.context());
    try {
        const handle = await register(editor, t);
        const data = await proposal(editor, title, true, true);
        data.route.description = 'Cross the brook at the bridge.';
        data.route.segments[0]![1] = [10.0012, 60.0021, 26];
        const bridge = { kind: 'toilet', name: 'Bridge', lat: 60.0021, lon: 10.0012, note: 'Open daily' };
        data.route.places[0]!.lon += 0.00004;
        data.route.places.push(bridge);
        const result = await editor.request.post(`/account/contributed-routes/${id}/revisions`, {
            headers: { 'X-XSRF-TOKEN': await xsrf(editor) },
            data: { ...data, revision: 1, changes: 'Corrected a bend and added a toilet.' },
        });
        expect(result.ok()).toBe(true);
        await page.goto('/admin/turforslag?q=' + handle);
        await page.getByRole('button', { name: title, exact: true }).click();
        await expect(dialog.getByRole('link', { name: '@' + handle, exact: true })).toBeVisible();
        await expect(dialog).toContainText(t('admin.reviews.owner').replace('{name}', '@' + username));
        await expect(dialog).toContainText(t('admin.reviews.editor').replace('{name}', '@' + handle));
        const added = dialog.getByTestId('review-new-place');
        await expect(added).toContainText(bridge.name);
        await expect(added).toContainText(bridge.note);
        await added.click();
        await expect(dialog.getByTestId('review-inspection')).toContainText(bridge.name);
        const moved = dialog.getByTestId('review-move');
        await expect(moved).toContainText(/North.*2\s*m/);
        await moved.click();
        const before = dialog.getByTestId('review-move-before');
        const after = dialog.getByTestId('review-move-after');
        await expect(before).toBeInViewport();
        await expect(after).toBeInViewport();
        await expect(before).toHaveText(t('admin.reviews.before'));
        await expect(after).toHaveText(t('admin.reviews.after'));
        const from = (await before.boundingBox())!;
        const to = (await after.boundingBox())!;
        expect(Math.abs(to.x - from.x)).toBeGreaterThan(15);
        await dialog.getByTestId('review-fit').click();
        await expect(after).toBeHidden();
        const compare = dialog.getByTestId('review-compare');
        await compare.click();
        const diff = dialog.getByTestId('review-diff');
        await expect(diff).toContainText('Synthetic review text');
        await expect(diff).toContainText(data.route.description);
        await expect(diff.getByTestId('review-place-change')).toHaveCount(2);
        await expect(diff).toContainText(t('admin.reviews.added'));
        await expect(diff).toContainText(t('admin.reviews.dashed_before'));
        await expect(dialog.getByTestId('review-fit')).toBeVisible();
        await diff.getByTestId('review-focus-change').click();
        await dialog.getByRole('button', { name: t('admin.reviews.base_version').replace('{n}', '1') }).click();
        await expect(diff).toContainText(t('admin.reviews.dashed_after'));
        await expect(dialog.getByTestId('review-pin')).toHaveCount(1);
        await diff.getByRole('button', { name: /Bridge/ }).click();
        await expect(dialog.getByTestId('review-inspection')).toContainText('Bridge');
        await expect(dialog.getByTestId('review-pin')).toHaveCount(2);
        await page.setViewportSize({ width: 375, height: 740 });
        expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
        await approve();
        await page.goto('/admin/turforslag?route=' + id);
        await compare.click();
        await expect(diff).toContainText('Open daily');
        await expect(dialog).toContainText(t('admin.reviews.version').replace('{n}', '2'));
        await editor.goto('/kart?r=' + id);
        await liveMapReady(editor);
        await expect(editor.getByTestId('route-author')).toContainText(username);
        await editor.getByTestId('route-author-open').click();
        await expect(editor.getByTestId('route-author-dialog')).toBeVisible();
        await editor.keyboard.press('Escape');
        await expect(editor.getByTestId('route-author-dialog')).toBeHidden();
        await expect(editor.getByTestId('route-preview-title')).toHaveText(title);
        await inspectProfile(editor);
        // Intercept the handoff synchronously: no location or request can leave the browser.
        await editor.evaluate(() => {
            window.open = (...args) => {
                Object.assign(window, { opened: args });
                return null;
            };
        });
        const opened = () => editor.evaluate(() => Reflect.get(window, 'opened'));
        const place = editor.getByTestId('route-place-dialog');
        const badge = editor
            .getByTestId('route-place-pin')
            .and(editor.getByRole('button', { name: bridge.name, exact: true }));
        await expect(badge).toBeVisible();
        await editor.getByTestId('map-finder-close').click();
        await expect(editor.getByTestId('route-preview')).toHaveCount(0);
        await expect(editor.getByTestId('route-card')).toHaveCount(0);
        await expect(editor.getByTestId('route-place-pin')).toHaveCount(0);
        await editor.evaluate((code) => {
            location.hash = '14/60.001/10.001&r=' + code;
        }, encodeRouteId(id));
        await expect(editor.getByTestId('route-preview-title')).toHaveText(title);
        await expect(badge).toBeVisible();
        // The badge still lets a pan start there. Hold it still before release so the map has no momentum.
        await badge.hover();
        const tip = editor.getByTestId('route-place-tooltip');
        await expect(tip).toBeInViewport({ ratio: 1 });
        await expect(tip).toContainText(bridge.name);
        await expect(tip).toContainText(t('trip.story.toilet'));
        await expect(tip).toContainText(bridge.note);
        await expect(badge).not.toHaveAttribute('title');
        const box = (await badge.boundingBox())!;
        await editor.mouse.down();
        await expect(tip).toBeHidden();
        await editor.mouse.move(box.x + box.width / 2 + 65, box.y + box.height / 2, { steps: 8 });
        await editor.waitForTimeout(200);
        await editor.mouse.up();
        await expect.poll(async () => (await badge.boundingBox())!.x - box.x).toBeGreaterThan(40);
        await expect(place).toBeHidden();
        await badge.click();
        await expect(tip).toBeHidden();
        await expect(place).toContainText(bridge.name);
        await expect(place).toContainText(bridge.note);
        expect(await opened()).toBeUndefined();
        await place.getByTestId('route-place-google').click();
        expect(await opened()).toEqual([
            'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(bridge.lat + ',' + bridge.lon),
            '_blank',
            'noopener,noreferrer',
        ]);
        await place.getByTestId('route-place-zoom').click();
        await centredOnPlace(editor, bridge, title);

        const parking = data.route.places[0]!;
        await editor.getByTestId('route-places-toggle').click();
        const list = editor.getByTestId('route-places');
        const bridgeRow = list.getByTestId('route-place-open').filter({ hasText: bridge.name });
        await bridgeRow.hover();
        await expect(badge).toHaveClass(/highlighted/);
        await expect(badge.locator('.walker-pin')).toHaveCSS('outline-style', 'solid');
        await list.getByTestId('route-place-locate').first().hover();
        await expect(badge).not.toHaveClass(/highlighted/);
        await expect(editor.locator('.route-place-pin.highlighted')).toHaveAccessibleName(parking.name);
        await editor.getByTestId('route-places-toggle').hover();
        await expect(editor.locator('.route-place-pin.highlighted')).toHaveCount(0);
        await bridgeRow.focus();
        await expect(badge).toHaveClass(/highlighted/);
        await list.getByTestId('route-place-open').filter({ hasText: parking.name }).click();
        await expect(place).toContainText(parking.name);
        await expect(place).toContainText(parking.note);
        await editor.keyboard.press('Escape');
        await expect(place).toBeHidden();
        await list.getByTestId('route-place-locate').first().click();
        await centredOnPlace(editor, parking, title);
        const history = editor.getByTestId('route-history-toggle');
        await expect(history).toContainText(handle);
        await history.click();
        await expect(editor.getByTestId('route-history')).toContainText('Corrected a bend and added a toilet.');
        await expect(editor.getByTestId('route-history')).toContainText(username);

        // Return through the actual map menu, including the published version id in the editor link.
        await editor.getByTestId('route-more').click();
        await editor.getByTestId('route-amend').click();
        const publish = editor.locator('[data-tool=submit]:visible');
        await expect(publish).toHaveAccessibleName(t('gpx.picture.amend'));
        await publish.click();
        const form = editor.getByTestId('submit-route');
        const next = form.getByTestId('route-next');
        await expect(form.getByTestId('submission-description')).toHaveValue(data.route.description);
        await form.getByTestId('submission-description').fill('Use the footbridge on the left.');
        await form.getByTestId('amendment-changes').fill('Clarified which bridge to take.');
        await next.click();
        await expect(form.locator('.plan-places input')).toHaveCount(0);
        await next.click();
        await form.getByTestId('route-walked').check();
        await form.getByTestId('route-accepted').check();
        const [response] = await Promise.all([
            editor.waitForResponse(`/account/contributed-routes/${id}/revisions`),
            next.click(),
        ]);
        expect(await response.json()).toMatchObject({ id, revision: 3 });
        expect((await (await editor.request.get('/account/route-plans')).json()).plans).toEqual([]);
        const published = await (await editor.request.get(`/api/routes/${id}/history`)).json();
        expect(published.revisions.map((entry: { revision: number }) => entry.revision)).toEqual([2, 1]);
    } finally {
        await editor.close();
    }

    // A guest on a phone sees the creator's credited routes, including the approved edit by another walker.
    const guest = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true });
    await withoutForecast(guest.context());
    try {
        await guest.goto('/kart?r=' + id);
        await liveMapReady(guest);
        const author = guest.getByTestId('route-author');
        const details = guest.getByTestId('route-details');
        await expect(author).toContainText(username);
        await expect(details).toBeVisible();
        await expect.poll(async () => (await author.boundingBox())!.y < (await details.boundingBox())!.y).toBe(true);
        await author.getByTestId('route-author-open').tap();
        const routes = guest.getByTestId('route-author-dialog');
        const rows = routes.getByTestId('author-route');
        await expect(rows).toHaveCount(2);
        await expect(rows).toContainText([newer, title]);
        await expect(routes).not.toContainText(anonymous);
        for (const row of await rows.all()) await expect(row.locator('svg').first()).toBeVisible();
        expect(await routes.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        await rows.first().tap();
        await expect(routes).toBeHidden();
        await expect(guest.getByTestId('route-preview-title')).toHaveText(newer);
        await expect(author).toContainText(username);
        await guest.getByTestId('route-follow').tap();
        await guest.getByTestId('map-pair-route').tap();
        await guest.getByTestId('map-follow-name').tap();
        const panel = guest.getByTestId('map-follow-details');
        await expect(panel).toBeVisible();
        await expect(panel).toContainText(username);
        await expect(panel).toContainText('Visible in preview');
        await expect(guest.locator('dialog[open]')).toHaveCount(0);
        await panel.getByTestId('route-profile-handle').tap({ position: { x: 80, y: 20 } });
        await expect(guest.getByTestId('route-profile-point')).toBeVisible();
    } finally {
        await guest.close();
    }
});

test('a byline previews four routes, then opens the searchable collection, public edits and a guarded request', async ({
    page,
    browser,
    baseURL,
}) => {
    test.skip(!!databaseMissing() || !readMarker(), 'The contributor page needs the suite database.');
    const username = await register(page, t);
    const titles = ['North ridge', 'Alder grove', 'Birch lake', 'Elm woods', 'Cedar hill'];
    const ids = [];
    for (const title of titles) ids.push(await submit(page, title, true));
    await submit(page, 'Uncredited trail');
    const anchor = ids[0]!;
    // Assign distinct first publication dates to this synthetic walker's routes, independent of test speed.
    const publish = () => {
        const db = psqlConnection(readMarker()!.url);
        try {
            execFileSync('psql', [db.url, '-Xq', '-v', 'ON_ERROR_STOP=1', '-v', 'owner=' + username], {
                env: db.env,
                input: `UPDATE contributed_route_versions v SET status='accepted', reviewed_at=now() - interval '1 day' + v.id * interval '1 second'
                          FROM contributed_routes r JOIN users u ON r.owner_id=u.id
                         WHERE r.id=v.route_id AND u.username=:'owner' AND v.id=r.latest_version AND v.status<>'accepted';
                        UPDATE contributed_routes r SET published_version=latest_version FROM users u
                         WHERE r.owner_id=u.id AND u.username=:'owner';`,
            });
        } finally {
            db.remove();
        }
    };
    publish();
    const data = await proposal(page, titles[0]!, true, true);
    data.route.description = 'A new bridge near the shelter.';
    const revision = await page.request.post('/account/contributed-routes/' + anchor + '/revisions', {
        headers: { 'X-XSRF-TOKEN': await xsrf(page) },
        data: { ...data, revision: 1, changes: 'Updated the description of the bridge.' },
    });
    expect(revision.ok()).toBe(true);
    publish();
    const reader = await browser.newPage({ baseURL, viewport: { width: 1440, height: 900 } });
    await withoutForecast(reader.context());
    try {
        await register(reader, t);
        await reader.goto('/kart?r=' + anchor);
        await liveMapReady(reader);
        await reader.getByTestId('route-author-open').click();
        await expect(reader.getByTestId('author-route')).toContainText(titles.slice(1).reverse());
        await expect(reader.getByTestId('author-route')).toHaveCount(4);
        await reader.getByTestId('author-routes-all').click();
        await expect(reader).toHaveURL('/ruter/' + anchor + '/forfatter');
        const rows = reader.getByTestId('author-result');
        await expect(rows).toHaveCount(5);
        await expect(rows.first()).toContainText('Cedar hill');
        await expect(reader.getByTestId('author-stats').locator('dd').first()).toHaveText('5');
        await expect(reader.getByTestId('author-page')).not.toContainText('Uncredited trail');
        await expect(reader.getByTestId('author-edit')).toContainText('Updated the description of the bridge.');
        await expect(reader.getByTestId('author-edit').locator('a')).toHaveAttribute('href', '/kart/?r=' + anchor);
        expect(await axeViolations(reader, 'main')).toEqual([]);
        await reader.getByTestId('sort-title').click();
        await expect(rows.first()).toContainText('Alder grove');
        await reader.getByTestId('sort-title').click();
        await expect(rows.first()).toContainText('North ridge');
        const search = reader.getByTestId('author-search');
        await expect(reader.locator('.author-search svg circle')).toBeVisible();
        await search.fill('north ');
        await expect(rows).toHaveCount(1);
        await expect(search).toHaveValue('north ');
        await search.pressSequentially('ridge');
        await expect(reader).toHaveURL(/q=north\+ridge/);
        await expect(rows).toHaveCount(1);
        await search.fill('no such walk');
        await expect(rows).toHaveCount(0);
        await expect(reader.getByText(t('contributor.no_routes'))).toBeVisible();
        await search.clear();
        await expect(rows).toHaveCount(5);
        await reader.getByTestId('author-add').click();
        await expect(reader.getByTestId('author-relationship')).toHaveText(t('contributor.sent'));
        await reader.reload();
        await expect(reader.getByTestId('author-relationship')).toHaveText(t('contributor.sent'));
        await reader.setViewportSize({ width: 320, height: 568 });
        await reader.goto('/es/ruter/' + anchor + '/forfatter');
        await expect(rows).toHaveCount(5);
        await reader.getByRole('combobox').selectOption('title');
        await expect(rows.first()).toContainText('Alder grove');
        expect(await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await rows.first().getByRole('link').click();
        await expect(reader.getByTestId('route-preview-title')).toHaveText('Alder grove');
    } finally {
        await reader.close();
    }
});

test('place photos use the shared viewer and stay pending until review', async ({ page, browser, baseURL }) => {
    test.skip(!!databaseMissing() || !readMarker(), 'The admin test needs the suite database.');
    const username = await administrator(page);
    const title = 'Place ' + username.username;
    const id = await submit(page, title, true);
    await page.goto('/admin/turforslag?q=' + username.username);
    await page.getByRole('button', { name: title, exact: true }).click();
    await page
        .getByRole('dialog')
        .getByRole('button', { name: t('admin.reviews.approve') })
        .click();
    await expect(page.getByText(t('admin.reviews.done.approve'), { exact: true })).toBeVisible();
    await page.goto('/kart?r=' + id);
    await liveMapReady(page);
    await page.getByTestId('route-places-toggle').click();
    await page.getByTestId('route-place-open').first().click();
    const place = page.getByTestId('route-place-dialog');
    await place.getByTestId('add-place-photos').click();
    const gallery = page.getByTestId('route-photo-gallery');
    const data = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 48;
        return canvas.toDataURL('image/jpeg').split(',')[1]!;
    });
    await gallery
        .locator('input[type=file]')
        .setInputFiles({ name: 'place.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(data, 'base64') });
    await expect(gallery.locator('.photo-question')).toBeVisible();
    await expect(gallery.getByRole('slider')).toHaveCount(0);
    const desktop = page.viewportSize()!;
    for (const size of [desktop, { width: 360, height: 740 }]) {
        await page.setViewportSize(size);
        const note = (await gallery.locator('.photo-question').boundingBox())!;
        const map = (await gallery.locator('.photo-spot > svg').boundingBox())!;
        const caption = (await gallery.locator('.photo-spot strong').boundingBox())!;
        const icon = gallery.locator('.photo-spot strong svg');
        await expect(icon).toBeVisible();
        const symbol = (await icon.boundingBox())!;
        expect(symbol.x + symbol.width).toBeLessThan(caption.x + caption.width);
        expect(Math.abs(symbol.y + symbol.height / 2 - caption.y - caption.height / 2)).toBeLessThan(2);
        expect(note.x + note.width).toBeLessThan(map.x);
        expect(Math.abs(note.y - map.y)).toBeLessThan(2);
        expect(caption.y).toBeGreaterThan(map.y + map.height);
        expect(Math.abs(caption.x + caption.width / 2 - map.x - map.width / 2)).toBeLessThan(2);
    }
    await page.setViewportSize(desktop);
    await gallery.locator('.photo-actions .primary').click();
    await expect(gallery).toBeHidden();
    const carousel = place.getByTestId('photo-carousel');
    await expect(carousel).toContainText(t('photos.pending'));
    await carousel.locator('.photo-row button').first().click();
    await expect(gallery.locator('.photo-large')).toBeVisible();
    await expect(gallery).toContainText(t('photos.pending'));
    await expect(gallery.locator('.photo-credit')).toContainText(t('community.photos.sender'));
    for (const size of [
        { width: 320, height: 568 },
        { width: 360, height: 740 },
        { width: 667, height: 375 },
    ]) {
        await page.setViewportSize(size);
        await expect(gallery.locator('.photo-credit')).toBeInViewport({ ratio: 1 });
        await expect(gallery.locator('.photo-frame')).toBeInViewport({ ratio: 1 });
        const actions = gallery.locator('.photo-actions');
        const remove = (await actions.locator('.square').boundingBox())!;
        const approve = (await actions.locator('.primary').boundingBox())!;
        expect(Math.abs(remove.y + remove.height / 2 - approve.y - approve.height / 2)).toBeLessThan(2);
    }
    await page.setViewportSize(desktop);
    await expect(gallery.getByRole('link', { name: '@' + username.username })).toHaveAttribute(
        'href',
        '/ruter/' + id + '/forfatter',
    );
    await page.keyboard.press('Escape');
    await expect(place).toBeVisible();
    await page.goto('/admin/turforslag?q=' + username.username);
    await expect(page.locator('.review-marker')).toContainText(t('admin.reviews.marker_photo'));
    const entry = page.locator('.review-open').filter({ hasText: title });
    for (const width of [1728, 360]) {
        await page.setViewportSize({ width, height: 800 });
        const thumbnail = (await entry.locator('img').boundingBox())!;
        const marker = (await page.locator('.review-marker').boundingBox())!;
        const label = (await entry.locator('.review-caption > span').boundingBox())!;
        if (width === 1728) {
            expect(Math.abs(label.y + label.height / 2 - marker.y - marker.height / 2)).toBeLessThan(2);
            expect(Math.abs(thumbnail.y + thumbnail.height / 2 - marker.y - marker.height / 2)).toBeLessThan(2);
        } else {
            expect(Math.abs(marker.x - label.x)).toBeLessThan(2);
            expect(marker.x).toBeGreaterThanOrEqual(thumbnail.x + thumbnail.width);
            expect(marker.x + marker.width).toBeLessThanOrEqual(width);
        }
    }
    await page.setViewportSize(desktop);
    await entry.click();
    const review = page.getByRole('dialog', { name: t('admin.reviews.marker_photo') });
    await expect(review.locator('.review-marker')).toContainText('North');
    for (const size of [
        { width: 320, height: 568 },
        { width: 360, height: 740 },
        { width: 667, height: 375 },
        desktop,
    ]) {
        await page.setViewportSize(size);
        const footer = review.locator('.review-actions:visible');
        const map = (await review.locator('.photo-map').boundingBox())!;
        expect(map.y + map.height).toBeLessThanOrEqual((await footer.boundingBox())!.y + 1);
        await expect(review.getByRole('button', { name: t('admin.reviews.approve') })).toBeInViewport({ ratio: 1 });
        await expect(review.getByRole('button', { name: t('admin.reviews.reject'), exact: true })).toBeInViewport({
            ratio: 1,
        });
    }
    await expect(review.locator('.review-marker svg')).toBeVisible();
    await expect(review.getByRole('link', { name: title })).toBeVisible();
    await expect(review.locator('.photo-map-pin')).toBeVisible();
    const credits = review.locator('.maplibregl-ctrl-attrib');
    await expect(credits).toHaveClass(/maplibregl-compact/);
    await expect(credits).not.toHaveClass(/maplibregl-compact-show/);
    await credits.locator('summary').click();
    await expect(credits).toHaveClass(/maplibregl-compact-show/);
    await credits.locator('summary').click();
    await review.locator('.photo-map canvas').click();
    await expect(review.getByRole('slider')).toHaveCount(0);
    await expect(review.locator('.review-marker')).toContainText('North');
    await expect(review.getByRole('button', { name: t('admin.reviews.reset_pin') })).toHaveCount(0);
    // With wide spacing the answers need two rows. They still hide nothing that has the focus (WCAG 2.4.11).
    await page.setViewportSize({ width: 320, height: 568 });
    await page.addStyleTag({ content: '* { letter-spacing: 0.12em !important; word-spacing: 0.16em !important; }' });
    const answers = review.locator('.review-actions:visible');
    await expect.poll(async () => (await answers.boundingBox())!.height).toBeGreaterThan(110);
    await review.evaluate((dialog) => dialog.scrollTo(0, 0));
    await review.locator('.modal-head button').focus();
    await reach(page, 'dialog[open] .maplibregl-ctrl-attrib-button');
    await reach(page, 'dialog[open] .review-meta .admin-link');
    await page.setViewportSize(desktop);

    const reviewer = await browser.newPage({ baseURL });
    await withoutForecast(reviewer.context());
    try {
        await administrator(reviewer);
        await reviewer.goto('/kart?r=' + id);
        await liveMapReady(reviewer);
        await reviewer.getByTestId('route-places-toggle').click();
        await reviewer.getByTestId('route-place-open').first().click();
        const marker = reviewer.getByTestId('route-place-dialog');
        const photos = marker.getByTestId('photo-carousel');
        await expect(photos).toContainText(t('photos.pending'));
        await photos.locator('.photo-row button').first().click();
        const viewer = reviewer.getByTestId('route-photo-gallery');
        await expect(viewer.locator('.photo-large')).toBeVisible();
        await expect(viewer.locator('.photo-credit')).toContainText(t('community.photos.sender'));
        await expect(viewer.getByRole('link', { name: '@' + username.username })).toHaveAttribute(
            'href',
            '/ruter/' + id + '/forfatter',
        );
        const opened = reviewer.waitForEvent('popup');
        await viewer.getByRole('link', { name: '@' + username.username }).click();
        const profile = await opened;
        await expect(profile.getByTestId('author-result')).toContainText(title);
        await profile.close();
        await viewer.getByRole('button', { name: t('community.photos.approve') }).click();
        await expect(viewer).toBeHidden();
        await expect(photos.locator('img')).toHaveAttribute('src', /\/api\/routes\/photos\//);
        await expect(photos).not.toContainText(t('photos.pending'));
        await expect(marker).toBeVisible();
        await reviewer.keyboard.press('Escape');
        await expect(marker).toBeHidden();
        await reviewer.getByTestId('route-preview').locator('.photo-row button').first().click();
        await expect(viewer.locator('.photo-place-name')).toContainText('North');
        await expect(viewer.locator('.photo-place-name svg')).toBeVisible();
        await viewer.locator('.photo-spot button').click();
        await expect(viewer).toBeHidden();
        await expect(reviewer.locator('.route-place-pin').first()).toBeVisible();
        await expect(reviewer.getByTestId('route-photo-pin')).toHaveCount(0);
    } finally {
        await reviewer.close();
    }
});
