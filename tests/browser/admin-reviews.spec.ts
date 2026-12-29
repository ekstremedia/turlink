// A real private proposal and the panel that reviews it. The author's own copy stays separate.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { encodeRouteId } from '../../resources/js/map/view-link';
import { liveMapReady } from './support';
import { register } from './accounts-support';
import { administrator } from './administrator';
import { databaseMissing, psqlConnection, readMarker } from './database';
import { xsrf } from './trips-support';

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

/** A synthetic contribution with a recognisable line and an off-centre place. */
async function submit(sender: Page, title: string, showAuthor = false, heights = true): Promise<string> {
    const options = await sender.request.get('/account/contributed-routes');
    expect(options.ok()).toBe(true);
    const { terms } = await options.json();
    const submitted = await sender.request.post('/account/contributed-routes', {
        headers: { 'X-XSRF-TOKEN': await xsrf(sender) },
        data: {
            route: {
                title,
                description: 'Synthetic review text',
                source: 'drawing',
                segments: [
                    [
                        [10, 60, heights ? 20 : null],
                        [10.001, 60.002, heights ? 26 : null],
                        [10.004, 60.003, heights ? 18 : null],
                    ],
                ],
                places: [{ kind: 'parking', lat: 60.002, lon: 10.001, name: 'North', note: 'Visible in preview' }],
            },
            activity: 'walking',
            grade: 'easy',
            finish: 'one_way',
            months: [6],
            suitable: [],
            access: '',
            show_author: showAuthor,
            month: null,
            duration_s: null,
            licence: 'CC0',
            changes: '',
            locale: 'nb',
            terms,
            walked: true,
            accepted: true,
        },
    });
    expect(submitted.ok()).toBe(true);
    const { id } = await submitted.json();
    return id;
}

test('review without heights has a visible slider and asks for a reason only when declining', async ({ page }) => {
    test.skip(!!databaseMissing() || !readMarker(), 'The admin test needs the suite database.');
    const { username } = await administrator(page);
    const title = 'Dalstien ' + username;
    const id = await submit(page, title, false, false);
    await page.goto('/admin/reviews?q=' + username);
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

test('select a known route directly, find the approval and open its editor or add its author', async ({
    page,
    browser,
    baseURL,
}) => {
    test.skip(!!databaseMissing() || !readMarker(), 'The admin test needs the suite database.');
    test.setTimeout(90_000);
    const { username } = await administrator(page);
    await page.goto('/profile');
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
    await page.goto('/admin/reviews?q=' + username);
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
    await page.goto('/map?r=' + id);
    await liveMapReady(page);
    const picture = page.getByTestId('route-author').locator('img');
    await expect(picture).toBeVisible();
    await expect(picture).toHaveAttribute('src', /^\/avatars\/[a-f0-9-]+$/);
    await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    const address = await picture.getAttribute('src');
    await page.getByTestId('route-more').click();
    const link = page.getByTestId('route-admin');
    await expect(link).toHaveAttribute('href', '/admin/reviews?route=' + id);
    await expect(page.getByTestId('route-friend')).toHaveCount(0);
    await page.goto((await link.getAttribute('href'))!);
    await expect(dialog).toContainText(title);
    await expect(dialog).toContainText(t('admin.reviews.approved_by').replace('{name}', '@' + username));
    await dialog.getByRole('link', { name: t('admin.reviews.edit') }).click();
    await page.getByTestId('publish-step-1').click();
    await expect(page.getByTestId('submission-title')).toHaveValue(title);

    const visitor = await browser.newPage({ baseURL });
    try {
        await register(visitor, t);
        await visitor.goto('/map?r=' + id);
        await liveMapReady(visitor);
        await expect(visitor.getByTestId('route-author')).toContainText(username);
        await visitor.getByTestId('route-more').click();
        await expect(visitor.getByTestId('route-friend')).toBeVisible();
        await expect(visitor.getByTestId('route-admin')).toHaveCount(0);
        await visitor.keyboard.press('Escape');
        await expect(visitor.getByTestId('route-friend')).toBeHidden();
        await expect(visitor.getByTestId('route-author').locator('img')).toHaveAttribute('src', address!);
        await page.goto('/profile');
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

test('inspect the map and notes, mark the current version, then approve the checked row', async ({
    page,
    browser,
    baseURL,
}) => {
    test.skip(!!databaseMissing() || !readMarker(), 'The admin test needs the suite database.');
    test.setTimeout(90_000);
    const sender = await browser.newPage({ baseURL });
    const reader = await browser.newPage({ baseURL });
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
        await expect(place).toHaveAccessibleName(t('admin.reviews.show_place').replace('{name}', 'North'));
        await scrub.press('Home');
        await expect(pin).toHaveAttribute('aria-pressed', 'false');
        await dialog.getByTestId('review-fit').click();
        await pin.click({ timeout: 5000 });
        await expect(place).toHaveAttribute('aria-pressed', 'true');
        await expect.poll(offset).toBeLessThan(2);
        await expect(dialog.getByRole('button', { name: t('admin.reviews.reject') })).toBeEnabled();
        await dialog.getByRole('button', { name: t('admin.reviews.mark') }).click();
        await expect(dialog.getByRole('button', { name: t('admin.reviews.approve') })).toBeEnabled();
        await page.keyboard.press('Escape');
        await checkbox.check();
        await page.getByRole('button', { name: t('admin.reviews.bulk').replace('{count}', '1') }).click();
        await dialog.getByRole('button', { name: t('admin.reviews.approve') }).click();
        await expect(page.locator('tbody tr')).toHaveCount(0);
        await expect(page.getByText(t('admin.reviews.done.approve'), { exact: true })).toBeVisible();
        await expect(page.getByRole('link', { name: t('admin.reviews.open_map') })).toHaveAttribute(
            'href',
            '/map?r=' + id,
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
        await expect(page).toHaveURL(/\/gpx/);
        const adminPlans = await (await page.request.get('/account/route-plans')).json();
        expect(adminPlans.plans).toHaveLength(1);
        await page.goto('/admin/actions');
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
        await reader.goto('/map#14/60.001/10.001');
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
        await expect(preview).toContainText('Visible in preview');

        // A second walker sees the actual catalogue response. No route or account request is stubbed.
        await reader.setViewportSize({ width: 390, height: 844 });
        const visitor = await register(reader, t);
        const address = `/map#14/60.001/10.001&r=${encodeRouteId(id)}`;
        await reader.goto(`/map?r=${id}`);
        await liveMapReady(reader);
        await expect(preview).toContainText('Synthetic review text');
        await expect(preview).toContainText('Visible in preview');
        await expect(preview.getByTestId('route-author')).toContainText(t('routes.preview.walker'));
        await reader.getByTestId('route-more').click();
        await reader.getByTestId('route-more-report').click();
        await reader.getByTestId('route-report-category').selectOption('danger');
        await reader.getByTestId('route-report-pin').click();
        await reader.locator('canvas.maplibregl-canvas').click({ position: { x: 100, y: 120 } });
        await expect(reader.getByRole('button', { name: t('routes.community.unpin') })).toBeVisible();
        const note = 'The footbridge is closed';
        await reader.getByTestId('route-report-message').fill(note);
        await reader.getByTestId('route-report-submit').click();
        await expect(reader.getByTestId('route-report-sent')).toBeVisible();
        await page.goto('/admin/reviews?kind=reports');
        await page.getByRole('searchbox').fill(visitor);
        await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe(visitor);
        await expect(page.locator('tbody tr')).toHaveCount(1);
        await page.getByRole('button', { name: t('admin.reviews.category.danger'), exact: true }).click();
        await expect(dialog).toContainText(note);
        await expect(dialog.getByTestId('plan-preview')).toBeVisible();
        await expect(dialog.locator('.plan-place')).toHaveCount(1);
        await dialog.getByRole('button', { name: t('admin.reviews.approve') }).click();
        await expect(dialog).toHaveCount(0);
        await reader.goto('/gpx');
        await reader.goto(address);
        await expect(preview).toContainText(note);
        await expect(reader.locator('.walker-pin')).toHaveCount(2);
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
