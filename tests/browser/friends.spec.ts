// Friends, blocks and what is shared with them in the BUILT app, in a real browser:
//
//   * `/venner`: two accounts befriend (a request, its count on the map's menu, accept), the page never says which of its
//     reasons refused a name (an unknown name, a blocked one and a name that blocked us read the same), a friend is removed or
//     blocked only after a question, and the focus never falls to the page behind a row that went;
//   * the share sheet's friend part: a trip is shared with a friend, who finds it under "Shared with me" on the map with a count
//     that goes when the group opens; the friend reads the CUT trip; withdrawing, removing the friend and blocking all end it;
//   * accessibility: axe, the stops (named, ringed, 44 px) and the text's contrast, in both themes and four languages, for the
//     friends page, the sheet's friend form and the finder's group.
//
// Every test needs accounts (the suite's throwaway database; they skip without one), each registered from an address of its own
// (`accounts-support.ts`). The contexts that only read name 203.0.113.41 to .64 themselves.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { axeViolations, faults, judge, lowContrast, nameOf, tabThrough, TARGET } from './accessibility';
import { register } from './accounts-support';
import { databaseMissing } from './database';
import { steadyGeolocation } from './geolocation';
import { liveMapReady, lineLength } from './support';
import { START, routeFrom, seedTrip, xsrf } from './trips-support';

test.setTimeout(120_000);

const LANGUAGES = ['nb', 'nn', 'en', 'es'] as const;
type Language = (typeof LANGUAGES)[number];
const messages = Object.fromEntries(
    LANGUAGES.map((code) => [code, JSON.parse(readFileSync(`lang/${code}.json`, 'utf8')) as Record<string, string>]),
) as Record<Language, Record<string, string>>;
/** A text of the page in `language` (Bokmål by default), with `{name}` and the like filled in. */
const t = (key: string, language: Language = 'nb', values: Record<string, string> = {}): string => {
    const text = messages[language][key];
    if (text === undefined) throw new Error(`no text ${key} in ${language}`);
    return text.replace(/\{(\w+)\}/g, (_all, name: string) => values[name] ?? `{${name}}`);
};
const prefixOf = (language: Language) => (language === 'nb' ? '' : `/${language}`);
/** Every account here registers as this name (`register`'s default, `accounts-support.ts`). */
const NAME = 'Kari Kartleser';

test.use({
    permissions: ['geolocation'],
    geolocation: { latitude: START.lat, longitude: START.lon, accuracy: 8 },
    reducedMotion: 'reduce',
});

function needDatabase() {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
}

interface Person {
    context: BrowserContext;
    page: Page;
    username: string;
}

/** A browser context of its own (a person), registered and left signed in. */
async function person(browser: Browser, baseURL: string, theme?: 'dark' | 'light'): Promise<Person> {
    const context = await browser.newContext({
        baseURL,
        reducedMotion: 'reduce',
        permissions: ['geolocation'],
        geolocation: { latitude: START.lat, longitude: START.lon, accuracy: 8 },
    });
    if (theme) await context.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
    await steadyGeolocation(context);
    const page = await context.newPage();
    await register(page, t);
    const me = await page.request.get('/account/me');
    const username = (await me.json()).user.username as string;
    return { context, page, username };
}

/** A write through the site's own route, as the pages do (the session and the CSRF token). */
async function write(page: Page, method: 'post' | 'delete', path: string, data?: unknown) {
    return page.request[method](path, {
        headers: { 'X-XSRF-TOKEN': await xsrf(page), Accept: 'application/json' },
        ...(data === undefined ? {} : { data }),
    });
}

/** `from` asks `to`, `to` accepts: two accounts that are friends. Returns the friendship's id. */
async function befriend(from: Person, to: Person): Promise<number> {
    const asked = await write(from.page, 'post', '/account/friends', { username: to.username });
    expect(asked.status(), await asked.text()).toBe(201);
    const id = (await asked.json()).friendship.id as number;
    const accepted = await write(to.page, 'post', `/account/friends/${id}/accept`);
    expect(accepted.status(), await accepted.text()).toBe(200);
    return id;
}

/** The trip as the account reads it over the session: the status, and the body when it is there. */
async function readTrip(page: Page, uuid: string) {
    const response = await page.request.get(`/account/trips/${uuid}`, { headers: { Accept: 'application/json' } });
    return { status: response.status(), body: response.status() === 200 ? await response.json() : null };
}

/**
 * Holds what the page reads of its account until the returned function is called; writes go through. The first request that meets
 * another account's cookie retires the viewer, so a test about one of them must keep the map's own reads from being it. The reads
 * already on their way are waited for: their answers set the session cookie, which would undo the change of account.
 */
async function holdAccountReads(page: Page): Promise<() => void> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sent = (await page.requests()).filter((request) => new URL(request.url()).pathname.startsWith('/account/'));
    await page.route(/\/account\//, async (route) => {
        if (route.request().method() === 'GET') await gate;
        await route.continue();
    });
    await Promise.all(sent.map((request) => request.response()));
    return release;
}

/** The finder of the map, open, with the live map started. */
async function openFinder(page: Page, prefix = '') {
    await page.goto(`${prefix}/kart`);
    await expect(page.getByTestId('map-record')).toBeVisible();
    await liveMapReady(page);
    await page.getByTestId('map-find').click();
    await page.getByTestId('route-tab-mine').click();
    await expect(page.getByTestId('map-finder')).toBeVisible();
}

/** The trip's own page, with the sheet open. */
async function openSheet(page: Page, uuid: string, prefix = '') {
    await page.goto(`${prefix}/turer/${uuid}`);
    await expect(page.locator('#gpx-trip-title')).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('trip-share').click();
    await expect(page.getByTestId('share-sheet')).toBeVisible();
    await expect(page.getByTestId('share-friends')).toBeVisible();
}

test('a guest is sent to the login page of the language, and learns nothing of the page', async ({ page }) => {
    for (const language of LANGUAGES) {
        await page.goto(`${prefixOf(language)}/venner`);
        await expect(page).toHaveURL(new RegExp(`${prefixOf(language)}/logg-inn$`));
        await expect(page.locator('body')).not.toContainText(t('friends.add', language));
    }
});

test('a guest map fetches neither account data nor the Friends panel', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (request) => requests.push(new URL(request.url()).pathname));
    await page.goto('/en/kart');
    await expect(page.getByTestId('map-record')).toBeVisible();
    await page.getByTestId('map-menu').click();
    await expect(page.getByTestId('map-menu-login')).toBeVisible();
    await expect(page.getByTestId('map-friends')).toHaveCount(0);
    expect(requests.filter((path) => /\/account\/|friends-texts|FriendsView-|friend-list-/.test(path))).toEqual([]);
});

test('the map handles stale Cancel after Accept, refreshes both badges, and returns focus on Escape', async ({
    browser,
    baseURL,
}) => {
    needDatabase();
    const sender = await person(browser, baseURL!);
    const recipient = await person(browser, baseURL!);
    const { page } = sender;
    const viewer = recipient.page;
    await page.goto('/en/kart');
    await page.route('**/account/blocks', (route) => route.fulfill({ status: 503 }), { times: 1 });
    await page.getByTestId('map-friends').click();
    await page.getByTestId('friend-add-toggle').click();
    const field = page.getByTestId('friends-add-field');
    await field.fill(recipient.username);
    await page.getByTestId('friends-retry').click();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue(recipient.username);

    // The server commits the request while its response waits. Reopening keeps the write locked and the next draft.
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    await page.route(
        '**/account/friends',
        async (route) => {
            const response = await route.fetch();
            await pending;
            await route.fulfill({ response });
        },
        { times: 1 },
    );
    await page.getByTestId('friends-add').click();
    await field.fill('next_name');
    await page.keyboard.press('Escape');
    await page.getByTestId('map-friends').click();
    await expect(page.getByTestId('friends-add')).toBeDisabled();
    await expect(field).toHaveValue('');
    const reread = page.waitForRequest(
        (request) => request.url().endsWith('/account/friends') && request.method() === 'GET',
    );
    release();
    await reread;
    await expect(page.getByTestId('friends-add')).toBeEnabled();
    await expect(field).toHaveValue('next_name');
    await expect(page.getByTestId('friends-notice')).toHaveText(t('friends.request_sent', 'en', { name: NAME }));
    const cancel = page.locator('[data-testid^="friend-cancel-"]');
    await expect(cancel).toBeVisible();
    await viewer.goto('/kart');
    await expect(viewer.getByTestId('map-friends-badge')).toHaveText('1');
    await viewer.getByTestId('map-friends').press('Enter');
    await viewer.locator('[data-testid^="friend-accept-"]').click();
    await expect(viewer.getByTestId('friends-notice')).toBeFocused();
    await expect(viewer.getByTestId('map-friends-badge')).toHaveCount(0);
    await viewer.keyboard.press('Escape');
    await expect(viewer.getByTestId('map-friends')).toBeFocused();
    await cancel.click();
    await expect(page.getByTestId('friends-notice')).toHaveText(t('friends.changed', 'en'));
    await expect(page.getByTestId('friends-list')).toContainText(recipient.username);
    const friend = page
        .getByTestId('friends-list')
        .locator('[data-friendship]')
        .filter({ hasText: '@' + recipient.username });
    const more = friend.locator('[data-testid^="friend-more-"]');
    const block = friend.locator('[data-testid^="friend-block-"]');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(block).toBeHidden();
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await block.click();
    await page.getByTestId('friend-confirm-yes').click();
    await expect(page.getByTestId('friends-blocked')).toContainText(recipient.username);
    await page.locator('[data-testid^="friend-unblock-"]').click();
    await expect(page.getByTestId('friends-blocked')).toHaveCount(0);
    await expect(page).toHaveURL('/en/kart');

    // Reopen after the browser lost the cookie. The first private reads retire the old lists and badge. The map's own are held
    // meanwhile: one on its way would bring the cookie back, and one after it would take the button away before it is pressed.
    const letReadsGo = await holdAccountReads(viewer);
    await recipient.context.clearCookies();
    await viewer.getByTestId('map-friends').click();
    letReadsGo();
    await expect(viewer.getByTestId('map-friends-panel')).toHaveCount(0);
    await expect(viewer.getByTestId('map-friends')).toHaveCount(0);
    await expect(viewer.getByTestId('map-menu')).toBeFocused();
    await expect(viewer.getByText(t('map.error.sign_in_again'), { exact: true })).toBeVisible();
    await expect(viewer.getByTestId('map-record')).toBeVisible();
    await sender.context.close();
    await recipient.context.close();
});

test('the first recording upload waits for its original account when another tab replaces the session', async ({
    browser,
    baseURL,
}) => {
    needDatabase();
    const original = await person(browser, baseURL!);
    const replacement = await person(browser, baseURL!);
    const { page } = original;
    const owner = (await (await page.request.get('/account/me')).json()).user.id;
    const other = (await (await replacement.page.request.get('/account/me')).json()).user.id;
    await page.addInitScript(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));
    await page.goto('/en/kart');
    await expect(page.getByTestId('map-friends')).toBeVisible();
    await liveMapReady(page);
    await page.getByTestId('map-record').click();
    await page.getByTestId('map-zone-offer-skip').click();
    await expect(page.getByTestId('map-numbers')).toBeVisible();
    await original.context.setGeolocation({ latitude: START.lat + 0.0001, longitude: START.lon, accuracy: 8 });
    await expect.poll(() => lineLength(page)).toBe(1);
    // The recorder keeps fixes at least two seconds apart and only saves a walk with two or more.
    await page.waitForTimeout(2150);
    await original.context.setGeolocation({ latitude: START.lat + 0.0007, longitude: START.lon, accuracy: 8 });
    await expect.poll(() => lineLength(page)).toBe(2);
    // Finishing also refreshes the map lines and the live friends. Let the upload be the first check under the new cookie.
    const release = await holdAccountReads(page);
    const cookies = await original.context.cookies();
    await original.context.addCookies(await replacement.context.cookies());
    const refused = page.waitForResponse((r) => r.request().method() === 'PUT' && r.url().includes('/account/trips/'), {
        timeout: 10000,
    });
    await page.getByTestId('map-finish').click();
    await page.getByTestId('map-finish-save').click();
    const reply = await refused.finally(release);
    expect(await reply.request().headerValue('X-Expected-Account')).toBe(String(owner));
    expect(reply.status()).toBe(412);
    const uuid = new URL(reply.url()).pathname.split('/').at(-1)!;
    await expect.poll(() => page.evaluate(() => localStorage.getItem('turlink-account-id'))).toBe(String(other));
    expect((await readTrip(replacement.page, uuid)).status).toBe(404);
    await page.getByTestId('map-find').click();
    await page.getByTestId('route-tab-mine').click();
    await expect(page.getByTestId('map-finder')).toBeVisible();
    await expect(page.getByTestId(`map-trip-${uuid}`)).toHaveCount(0);
    // Leave first: an answer still on its way to this page would put the replacement's session cookie back.
    await page.goto('about:blank');
    await original.context.addCookies(cookies);
    await page.goto('/en/kart');
    await expect.poll(async () => (await readTrip(page, uuid)).body?.trip?.next_seq, { timeout: 20000 }).toBe(2);
    expect((await readTrip(replacement.page, uuid)).status).toBe(404);
    await Promise.all([original, replacement].map((person) => person.context.close()));
});

test('logout during a stalled flush cannot sign out the replacement viewer or invalidate their browser cookie', async ({
    browser,
    baseURL,
}) => {
    needDatabase();
    const original = await person(browser, baseURL!);
    const other = await person(browser, baseURL!);
    const { page } = original;
    const expected = (await (await page.request.get('/account/me')).json()).user.id;
    const replacement = (await (await other.page.request.get('/account/me')).json()).user.id;
    const cookies = await other.context.cookies();
    await page.goto('/en/kart');
    await expect(page.getByTestId('map-friends')).toBeVisible();
    await liveMapReady(page);
    await page.getByTestId('map-record').click();
    await page.getByTestId('map-zone-offer-skip').click();
    await expect(page.getByTestId('map-numbers')).toBeVisible();
    await original.context.setGeolocation({ latitude: START.lat + 0.0001, longitude: START.lon, accuracy: 8 });
    await expect.poll(() => lineLength(page)).toBe(1);
    // An answer to one of the map's own reads would put the original's session cookie back, and logout would be allowed.
    const resumeReads = await holdAccountReads(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/account/trips/*', async (route) => {
        if (route.request().method() !== 'PUT') return route.fallback();
        await gate;
        // A network failure leaves logout as the first request that sees the new cookie.
        await route.fulfill({ status: 503 });
    });
    const upload = page.waitForRequest((r) => r.method() === 'PUT' && r.url().includes('/account/trips/'));
    await page.getByTestId('map-menu').click();
    await page.getByTestId('map-menu-logout').click();
    await page.getByTestId('map-leave-go').click();
    await upload;
    const logout = page.waitForRequest((r) => r.url().endsWith('/logout'), { timeout: 15000 });
    await original.context.addCookies(cookies);
    release();
    const request = await logout;
    expect(await request.headerValue('X-Expected-Account')).toBe(String(expected));
    expect((await request.response())?.status()).toBe(412);
    resumeReads();
    await expect.poll(() => page.evaluate(() => localStorage.getItem('turlink-account-id'))).toBe(String(replacement));
    expect((await (await page.request.get('/account/me')).json()).user.id).toBe(replacement);
    await other.context.clearCookies();
    await other.context.addCookies(cookies.filter((cookie) => cookie.name === 'turlink_browser'));
    expect((await (await other.page.request.get('/account/me')).json()).user.id).toBe(replacement);
    await Promise.all([original, other].map((person) => person.context.close()));
});

test('reopening hides pending and blocked names until validation, then dismisses a replaced viewer', async ({
    browser,
    baseURL,
}) => {
    needDatabase();
    const original = await person(browser, baseURL!);
    const other = await person(browser, baseURL!);
    const blocked = await person(browser, baseURL!);
    const { page } = original;
    expect((await write(page, 'post', '/account/friends', { username: other.username })).status()).toBe(201);
    expect((await write(page, 'post', '/account/blocks', { username: blocked.username })).status()).toBe(201);
    await page.goto('/en/kart');
    await page.getByTestId('map-friends').click();
    await expect(page.getByTestId('friends-blocked')).toContainText(blocked.username);
    await expect(page.getByTestId('friends-requests-out')).toContainText(other.username);
    await page.getByTestId('friend-add-toggle').click();
    await page.getByTestId('friends-add-field').fill('private_draft');
    await page.keyboard.press('Escape');
    // Held before the cookie changes: a read by the map that met the new one first would open the panel for that account.
    const release = await holdAccountReads(page);
    await original.context.clearCookies();
    await original.context.addCookies(await other.context.cookies());
    await page.getByTestId('map-friends').click();
    await expect(page.getByTestId('friends-add-field')).toBeVisible();
    await expect(page.getByTestId('friends-add-field')).toHaveValue('');
    await expect(page.locator('body')).not.toContainText(other.username);
    await expect(page.locator('body')).not.toContainText(blocked.username);
    release();
    await expect(page.getByTestId('map-friends-panel')).toHaveCount(0);
    await expect(page.getByTestId('map-menu')).toBeFocused();
    await Promise.all([original, other, blocked].map((person) => person.context.close()));
});

test('history conceals old names during account verification and can recover a mismatched remembered ID', async ({
    browser,
    baseURL,
}) => {
    needDatabase();
    const first = await person(browser, baseURL!);
    const second = await person(browser, baseURL!);
    const other = await person(browser, baseURL!);
    const { page } = first;
    await befriend(first, second);
    const removable = await befriend(first, other);
    const reads: string[] = [];
    page.on('request', (request) => {
        if (request.url().endsWith('/account/me')) reads.push(request.url());
    });
    await page.goto('/en/venner');
    await expect(page.getByTestId('friends-list')).toContainText(second.username);
    expect(reads).toEqual([]);
    for (const peer of [second, other]) {
        const button = page.getByRole('button', {
            name: t('friends.remove', 'en') + ' ' + NAME + ' @' + peer.username,
            exact: true,
        });
        await button.click();
        await expect(page.getByRole('dialog')).toHaveAccessibleName(
            t('friends.confirm_remove_title', 'en', { name: NAME + ' (@' + peer.username + ')' }),
        );
        await page.keyboard.press('Escape');
        await expect(button).toBeFocused();
    }
    await page.locator('[data-testid^="friend-remove-"]').first().click();
    await expect(page.getByTestId('friend-confirm')).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await expect(page.getByTestId('friend-confirm')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(second.username);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expect(page.getByTestId('friends-list')).toContainText(second.username);
    await page.getByTestId(`friend-remove-${removable}`).click();
    await page.getByTestId('friend-confirm-yes').click();
    await expect(page.getByTestId(`friend-remove-${removable}`)).toHaveCount(0);
    await page.getByTestId('friends-settings').click();
    await expect(page).toHaveURL('/en/profil');
    await page.goBack();
    await expect(page.getByTestId('friends-list')).toContainText(second.username);
    await expect(page.getByTestId('friends-list')).not.toContainText(other.username);
    // Restore the pair so the replacement viewer has a distinct, non-empty list in the next check.
    await befriend(first, other);
    reads.length = 0;
    // A late profile subscription response would put the first viewer's cookie back.
    const release = await holdAccountReads(page);
    await page.getByTestId('friends-settings').click();
    await expect(page).toHaveURL('/en/profil');
    const cookies = await other.context.cookies();
    await first.context.clearCookies();
    await first.context.addCookies(cookies);
    await page.evaluate(() => localStorage.removeItem('turlink-account-id'));
    await page.goBack();
    await expect.poll(() => reads.length).toBe(1);
    await expect(page.getByTestId('friends-list')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(second.username);
    release();
    const recover = page.getByTestId('friends-rediscover');
    await expect(recover).toBeFocused();
    await page.evaluate(() => localStorage.setItem('turlink-account-id', '987654321'));
    await recover.click();
    await expect(page.getByTestId('friends-list')).toContainText(first.username);
    await expect(page.getByTestId('friends-list')).not.toContainText(second.username);
    await first.context.close();
    await second.context.close();
    await other.context.close();
});

test('two accounts befriend: the request, its count on the map’s menu, accepting it, and the focus after each press', async ({
    browser,
    baseURL,
}) => {
    needDatabase();
    const ola = await person(browser, baseURL!);
    const kari = await person(browser, baseURL!);

    // Ola asks by username. Success closes the form and returns focus to the button.
    // Landing on the private page with a session cookie but no device hint sets it before the action captures its viewer.
    await ola.page.evaluate(() => localStorage.removeItem('turlink-account'));
    await ola.page.goto('/venner');
    await ola.page.setViewportSize({ width: 375, height: 667 });
    const addFriend = ola.page.getByTestId('friend-add-toggle');
    const peer = ola.page.getByTestId('friends-add-field');
    await expect(ola.page.getByTestId('friends-empty')).toBeInViewport();
    await expect(addFriend).toHaveAttribute('aria-expanded', 'false');
    await expect(peer).toHaveCount(0);
    await addFriend.click();
    await expect(addFriend).toHaveAttribute('aria-expanded', 'true');
    await expect(peer).toBeFocused();
    await peer.fill(kari.username.toUpperCase());
    await peer.press('Escape');
    await expect(peer).toHaveCount(0);
    await expect(addFriend).toBeFocused();
    await addFriend.click();
    await expect(peer).toHaveValue(kari.username.toUpperCase());
    await ola.page.getByTestId('friends-add').click();
    await expect(ola.page.getByTestId('friends-notice')).toHaveText(t('friends.request_sent', 'nb', { name: NAME }));
    await expect(addFriend).toBeFocused();
    await expect(peer).toHaveCount(0);
    await expect(ola.page.getByTestId('friends-requests-out').locator('[data-testid^="friend-cancel-"]')).toBeVisible();

    // Kari's map counts the request on the navbar's Friends; the page of friends has it too.
    await kari.page.goto('/kart');
    await expect(kari.page.getByTestId('map-record')).toBeVisible();
    await expect(kari.page.getByTestId('map-friends-badge')).toHaveText('1');
    await kari.page.goto('/venner');

    // The request is hers to answer. Accepting takes the row away; the focus goes to the line that says so, not to the page.
    const incoming = kari.page.getByTestId('friends-requests-in');
    await expect(incoming).toContainText(NAME);
    await incoming.locator('[data-testid^="friend-accept-"]').click();
    await expect(kari.page.getByTestId('friends-notice')).toHaveText(t('friends.now_friends', 'nb', { name: NAME }));
    await expect(kari.page.getByTestId('friends-notice')).toBeFocused();
    await expect(incoming).toHaveCount(0);
    await expect(kari.page.getByTestId('friends-list')).toContainText(`@${ola.username}`);

    // Ola sees the friendship after a reload, and no request is left on either side; Kari's navbar has no count any more.
    await ola.page.reload();
    await expect(ola.page.getByTestId('friends-list')).toContainText(`@${kari.username}`);
    await expect(ola.page.getByTestId('friends-requests-out')).toHaveCount(0);
    await kari.page.goto('/kart');
    await expect(kari.page.getByTestId('map-record')).toBeVisible();
    await expect(kari.page.getByTestId('map-friends-badge')).toHaveCount(0);

    // Asking again for someone who is a friend already says so and doubles nothing.
    await addFriend.click();
    await expect(peer).toHaveValue('');
    await peer.fill(kari.username);
    await ola.page.getByTestId('friends-add').click();
    await expect(ola.page.getByTestId('friends-notice')).toHaveText(t('friends.already', 'nb', { name: NAME }));
    await expect(ola.page.getByTestId('friends-list').locator('li')).toHaveCount(1);
    await ola.context.close();
    await kari.context.close();
});

test('a trip shared with a friend from the sheet is under "Shared with me", the count goes when the group opens, and a withdrawal ends it', async ({
    browser,
    baseURL,
}) => {
    needDatabase();
    const owner = await person(browser, baseURL!);
    const friend = await person(browser, baseURL!);
    await befriend(owner, friend);
    const uuid = randomUUID();
    await seedTrip(owner.page, uuid, 'Fellestur', routeFrom(START));

    // Before the share the friend reads nothing: the trip is a 404, the same as for anyone.
    expect((await readTrip(friend.page, uuid)).status).toBe(404);

    // The sheet's friend part: one chosen friend, the account's settings as the start (200 m hidden), the GPX allowed.
    await openSheet(owner.page, uuid);
    await expect(owner.page.getByTestId('share-friends-hide')).toHaveValue('200');
    await expect(owner.page.getByTestId('share-friends-make')).toBeDisabled();
    await owner.page.getByTestId('share-friend-picker').getByRole('checkbox').check();
    await owner.page.getByTestId('share-friends-gpx').check();
    // A refused share says so in the friends' words, never "the link", and the focus is back on the button for another
    // try: it was disabled while the request was out, which takes the focus from it. A server that failed may have made
    // the share all the same, so that answer says it is unconfirmed instead.
    for (const [status, text] of [
        [422, 'share.sheet.friend_not_made'],
        [500, 'share.sheet.uncertain'],
    ] as const) {
        await owner.page.route(
            `**/account/trips/${uuid}/shares`,
            (route) => route.fulfill({ status, contentType: 'application/json', body: '{}' }),
            { times: 1 },
        );
        await owner.page.getByTestId('share-friends-make').click();
        await expect(owner.page.getByTestId('share-friends-error')).toHaveText(t(text));
        await expect(owner.page.getByTestId('share-friends-make')).toBeEnabled();
        await expect(owner.page.getByTestId('share-friends-make')).toBeFocused();
    }
    await owner.page.getByTestId('share-friends-make').click();
    await expect(owner.page.getByTestId('share-friends-notice')).toHaveText(t('share.sheet.friends_made'));
    // The button is disabled again (the choice was cleared): the focus is on the heading of the friends' part, inside the dialog.
    await expect(owner.page.locator('#share-friends-title')).toBeFocused();
    await expect(owner.page.getByTestId('share-friend-shares').locator('li')).toHaveCount(1);
    await expect(owner.page.getByTestId('share-friend-shares')).toContainText('200 m');

    // The friend's map counts it, and opening the group reads the list and marks it seen: the count goes, and stays gone.
    await friend.page.goto('/kart');
    await expect(friend.page.getByTestId('map-record')).toBeVisible();
    await liveMapReady(friend.page);
    await expect(friend.page.getByTestId('map-find-badge')).toHaveText('1');
    const seen = friend.page.waitForResponse(
        (response) => response.url().endsWith('/account/trips/shared/seen') && response.request().method() === 'POST',
    );
    await friend.page.getByTestId('map-find').click();
    await friend.page.getByTestId('route-tab-mine').click();
    expect((await seen).status()).toBe(204);
    const group = friend.page.getByTestId('map-finder-shared');
    await expect(group).toBeVisible();
    await expect(group.getByTestId(`map-trip-${uuid}`)).toContainText('Fellestur');
    await expect(group.getByTestId(`map-trip-${uuid}`)).toContainText(NAME);
    await expect(friend.page.getByTestId('map-find-badge')).toHaveCount(0);
    await friend.page.reload();
    await expect(friend.page.getByTestId('map-record')).toBeVisible();
    await expect(friend.page.getByTestId('map-find-badge')).toHaveCount(0);

    // Its review: whose it is, the GPX because the share allows it, and nothing to change. The trip read is the CUT one.
    await friend.page.getByTestId('map-find').click();
    await friend.page.getByTestId('route-tab-mine').click();
    await friend.page.getByTestId(`map-trip-${uuid}`).click();
    await expect(friend.page.getByTestId('map-review-title')).toHaveText('Fellestur');
    await expect(friend.page.getByTestId('map-review-owner')).toHaveText(
        t('map.review.shared_by', 'nb', { name: NAME }),
    );
    await friend.page.getByTestId(`map-trip-menu-${uuid}`).click();
    await expect(friend.page.getByTestId(`map-trip-gpx-${uuid}`)).toBeVisible();
    for (const gone of ['share', 'page', 'rename', 'delete']) {
        await expect(friend.page.getByTestId(`map-trip-${gone}-${uuid}`), gone).toHaveCount(0);
    }
    const read = await readTrip(friend.page, uuid);
    expect(read.status).toBe(200);
    expect(read.body.trip).toMatchObject({
        access: 'friend',
        gpx: true,
        cut: { start_m: 200, end_m: 200, empty: false },
    });
    // A kilometre of route (11 points) less 200 m at each end.
    expect(read.body.track.lat.length).toBeLessThan(11);

    // The owner changes the share to no GPX: the friend's GPX is refused at once.
    const shareId = (await owner.page
        .getByTestId('share-friend-shares')
        .locator('li')
        .first()
        .getAttribute('data-share'))!;
    await owner.page.getByTestId(`share-change-${shareId}`).click();
    await owner.page.getByTestId(`share-edit-gpx-${shareId}`).uncheck();
    // A refused Save keeps the form, says so in the friends' words and leaves the focus on Save; one the server failed on is unconfirmed.
    for (const [status, text] of [
        [422, 'share.sheet.friend_not_changed'],
        [500, 'share.sheet.uncertain'],
    ] as const) {
        await owner.page.route(
            `**/account/trips/${uuid}/shares/${shareId}`,
            (route) => route.fulfill({ status, contentType: 'application/json', body: '{}' }),
            { times: 1 },
        );
        await owner.page.getByTestId(`share-edit-save-${shareId}`).click();
        await expect(owner.page.getByTestId('share-friends-error')).toHaveText(t(text));
        await expect(owner.page.getByTestId(`share-edit-save-${shareId}`)).toBeEnabled();
        await expect(owner.page.getByTestId(`share-edit-save-${shareId}`)).toBeFocused();
    }
    await owner.page.getByTestId(`share-edit-save-${shareId}`).click();
    await expect(owner.page.getByTestId('share-friends-notice')).toHaveText(t('share.sheet.changed'));
    // The pressed button was replaced by its row's: the focus is back on Change, inside the dialog.
    await expect(owner.page.getByTestId(`share-change-${shareId}`)).toBeFocused();
    expect((await friend.page.request.get(`/account/trips/${uuid}/gpx`)).status()).toBe(403);

    // Withdrawn, it is gone for the friend at once, and the focus is on the list's heading, not the page behind.
    await owner.page.getByTestId(`share-withdraw-${shareId}`).click();
    await expect(owner.page.getByTestId('share-friends-notice')).toHaveText(t('share.sheet.friend_withdrawn'));
    await expect(owner.page.locator('#share-friends-title')).toBeFocused();
    await expect(owner.page.getByTestId('share-friend-shares')).toHaveCount(0);
    expect((await readTrip(friend.page, uuid)).status).toBe(404);
    await friend.page.reload();
    await expect(friend.page.getByTestId('map-record')).toBeVisible();
    await friend.page.getByTestId('map-find').click();
    await friend.page.getByTestId('route-tab-mine').click();
    await expect(friend.page.getByTestId('map-finder')).toBeVisible();
    await expect(friend.page.getByTestId('map-finder-shared')).toHaveCount(0);
    await owner.context.close();
    await friend.context.close();
});

test('removing a friend asks first, ends what was shared, and leaves the focus on the line that says so', async ({
    browser,
    baseURL,
}) => {
    needDatabase();
    const owner = await person(browser, baseURL!);
    const friend = await person(browser, baseURL!);
    await befriend(owner, friend);
    const uuid = randomUUID();
    await seedTrip(owner.page, uuid, 'Til alle venner', routeFrom(START));
    const shared = await write(owner.page, 'post', `/account/trips/${uuid}/shares`, {
        kind: 'all_friends',
        hide_ends_m: 0,
        gpx: false,
    });
    expect(shared.status(), await shared.text()).toBe(201);
    expect((await readTrip(friend.page, uuid)).status).toBe(200);

    await owner.page.goto('/venner');
    await owner.page.locator('[data-testid^="friend-remove-"]').click();
    // The question names what it ends; "Cancel" leaves everything as it was.
    const dialog = owner.page.getByTestId('friend-confirm');
    await expect(dialog).toBeVisible();
    await expect(
        owner.page.getByRole('heading', {
            name: t('friends.confirm_remove_title', 'nb', { name: NAME + ' (@' + friend.username + ')' }),
        }),
    ).toBeVisible();
    await owner.page.getByTestId('friend-confirm-no').click();
    await expect(dialog).toBeHidden();
    expect((await readTrip(friend.page, uuid)).status).toBe(200);

    await owner.page.locator('[data-testid^="friend-remove-"]').click();
    await owner.page.getByTestId('friend-confirm-yes').click();
    await expect(owner.page.getByTestId('friends-notice')).toHaveText(t('friends.done_removed', 'nb', { name: NAME }));
    await expect(owner.page.getByTestId('friends-notice')).toBeFocused();
    await expect(owner.page.getByTestId('friends-empty')).toBeVisible();

    // The friend reads nothing any more, and the list of what was shared with them is empty. Nobody told them.
    expect((await readTrip(friend.page, uuid)).status).toBe(404);
    const list = await friend.page.request.get('/account/trips/shared', { headers: { Accept: 'application/json' } });
    expect((await list.json()).trips).toEqual([]);
    await owner.context.close();
    await friend.context.close();
});

test('a block ends the friendship, and the blocked one’s refusal reads exactly like the refusal of a name that does not exist', async ({
    browser,
    baseURL,
}) => {
    needDatabase();
    const blocker = await person(browser, baseURL!);
    const blocked = await person(browser, baseURL!);
    await befriend(blocker, blocked);

    // The blocker blocks from the friend's row, after the question. The row goes into the list of the blocked.
    await blocker.page.goto('/venner');
    // A block that the server limits (the count of lookups is spent) is said on the status line, and the add field is not marked
    // invalid for something it did not do.
    await blocker.page.route(
        '**/account/blocks/conditional',
        (route) =>
            route.request().method() === 'POST'
                ? route.fulfill({
                      status: 429,
                      contentType: 'application/json',
                      body: JSON.stringify({ message: 'account.error.throttled' }),
                  })
                : route.fallback(),
        { times: 1 },
    );
    await blocker.page.locator('[data-testid^="friend-block-"]').click();
    await blocker.page.getByTestId('friend-confirm-yes').click();
    await expect(blocker.page.getByTestId('friends-notice')).toHaveText(t('account.error.throttled'));
    await expect(blocker.page.getByTestId('friends-notice')).toBeFocused();
    await expect(blocker.page.getByTestId('friends-error')).toHaveCount(0);
    await blocker.page.getByTestId('friend-add-toggle').click();
    await expect(blocker.page.getByTestId('friends-add-field')).not.toHaveAttribute('aria-invalid', 'true');
    await blocker.page.locator('[data-testid^="friend-block-"]').click();
    await expect(
        blocker.page.getByRole('heading', {
            name: t('friends.confirm_block_title', 'nb', { name: NAME + ' (@' + blocked.username + ')' }),
        }),
    ).toBeVisible();
    await blocker.page.getByTestId('friend-confirm-yes').click();
    await expect(blocker.page.getByTestId('friends-notice')).toHaveText(
        t('friends.done_blocked', 'nb', { name: NAME }),
    );
    await expect(blocker.page.getByTestId('friends-notice')).toBeFocused();
    await expect(blocker.page.getByTestId('friends-blocked')).toContainText(`@${blocked.username}`);
    await expect(blocker.page.getByTestId('friends-empty')).toBeVisible();

    // The blocked one sees no sign of it: no block, no request, an empty friends list.
    await blocked.page.goto('/venner');
    await expect(blocked.page.getByTestId('friends-empty')).toBeVisible();
    await expect(blocked.page.getByTestId('friends-blocked')).toHaveCount(0);
    await expect(blocked.page.getByTestId('friends-requests-out')).toHaveCount(0);

    // Asking the one who blocked, and asking a name nobody has, give the same words, in the same place, in every language.
    for (const language of LANGUAGES) {
        await blocked.page.goto(`${prefixOf(language)}/venner`);
        await blocked.page.getByTestId('friend-add-toggle').click();
        const field = blocked.page.getByTestId('friends-add-field');
        const error = blocked.page.getByTestId('friends-error');
        await field.fill(blocker.username);
        await blocked.page.getByTestId('friends-add').click();
        await expect(error).toHaveText(t('api.error.friend_unavailable', language));
        const forBlocker = await blocked.page.locator('.friends-view').innerText();
        await expect(field).toBeFocused();

        await field.fill('nobody_has_this_name');
        await blocked.page.getByTestId('friends-add').click();
        await expect(error).toHaveText(t('api.error.friend_unavailable', language));
        const forNobody = await blocked.page.locator('.friends-view').innerText();
        // The one thing that differs is the person's own text in the field, which innerText leaves out.
        expect(forBlocker).toBe(forNobody);
    }

    // Lifting the block brings nothing back, but the two may become friends again: the unblocked one can ask.
    await blocker.page.getByTestId('friends-blocked').locator('[data-testid^="friend-unblock-"]').click();
    await expect(blocker.page.getByTestId('friends-notice')).toHaveText(
        t('friends.done_unblocked', 'nb', { name: NAME }),
    );
    await expect(blocker.page.getByTestId('friends-notice')).toBeFocused();
    await expect(blocker.page.getByTestId('friends-blocked')).toHaveCount(0);
    await expect(blocker.page.getByTestId('friends-empty')).toBeVisible();
    await blocked.page.goto('/venner');
    await blocked.page.getByTestId('friend-add-toggle').click();
    await blocked.page.getByTestId('friends-add-field').fill(blocker.username);
    await blocked.page.getByTestId('friends-add').click();
    await expect(blocked.page.getByTestId('friends-notice')).toHaveText(
        t('friends.request_sent', 'nb', { name: NAME }),
    );
    await blocker.context.close();
    await blocked.context.close();
});

// --- Accessibility ---------------------------------------------------------------------------------------------------------------

/**
 * Four accounts for each language, made once for its tests, which only look: `owner` has a trip shared with `viewer`, `viewer`
 * has a friend (`owner`), a request from `asker` and a block of `bothered`. Each person's session is kept as storage state and
 * each test opens its own context with it (a theme chosen before the page loads). Not one set for all four languages: an
 * account may read 120 times a minute, and the tests of them all, run one after another, ask for more.
 */
test.describe('accessibility', () => {
    test.describe.configure({ mode: 'serial' });

    for (const [languageIndex, language] of LANGUAGES.entries())
        test.describe(language, () => {
            let uuid = '';
            let owner: Awaited<ReturnType<BrowserContext['storageState']>> | null = null;
            let viewer: Awaited<ReturnType<BrowserContext['storageState']>> | null = null;

            test.beforeAll(async ({ browser, baseURL }) => {
                if (databaseMissing() !== null) return;
                const sharer = await person(browser, baseURL!);
                const looker = await person(browser, baseURL!);
                const asker = await person(browser, baseURL!);
                const bothered = await person(browser, baseURL!);
                await befriend(sharer, looker);
                const asked = await write(asker.page, 'post', '/account/friends', { username: looker.username });
                expect(asked.status()).toBe(201);
                const blocked = await write(looker.page, 'post', '/account/blocks', { username: bothered.username });
                expect(blocked.status(), await blocked.text()).toBe(201);
                uuid = randomUUID();
                await seedTrip(sharer.page, uuid, 'Rundt vannet', routeFrom(START));
                const shared = await write(sharer.page, 'post', `/account/trips/${uuid}/shares`, {
                    kind: 'all_friends',
                    hide_ends_m: 200,
                    gpx: true,
                });
                expect(shared.status(), await shared.text()).toBe(201);
                owner = await sharer.context.storageState();
                viewer = await looker.context.storageState();
                for (const one of [sharer, looker, asker, bothered]) await one.context.close();
            });

            for (const [themeIndex, theme] of (['dark', 'light'] as const).entries()) {
                const where = `${language}, ${theme}`;
                const from = (offset: number) => `203.0.113.${41 + languageIndex * 6 + themeIndex * 3 + offset}`;
                const open = (browser: Browser, baseURL: string, state: typeof owner, address: string) =>
                    browser
                        .newContext({
                            baseURL,
                            storageState: state!,
                            reducedMotion: 'reduce',
                            permissions: ['geolocation'],
                            geolocation: { latitude: START.lat, longitude: START.lon, accuracy: 8 },
                            extraHTTPHeaders: { 'X-Forwarded-For': address },
                        })
                        .then(async (context) => {
                            await context.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
                            return context;
                        });

                test(`the friends page, ${where}: stops of 44 px with a ring and a name, contrast and axe`, async ({
                    browser,
                    baseURL,
                }) => {
                    needDatabase();
                    const context = await open(browser, baseURL!, viewer, from(0));
                    const page = await context.newPage();
                    await page.goto(`${prefixOf(language)}/venner`);
                    await expect(page.getByTestId('friends-page')).toBeVisible();
                    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
                    await expect(page.locator('html')).toHaveAttribute('lang', language);
                    // All three lists are there to be judged: a request, a friend, a block.
                    for (const list of ['friends-requests-in', 'friends-list', 'friends-blocked']) {
                        await expect(page.getByTestId(list), list).toBeVisible();
                    }

                    const toggle = page.getByTestId('friend-add-toggle');
                    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
                    await toggle.click();
                    await expect(page.getByTestId('friends-add-field')).toBeFocused();
                    const stops = await tabThrough(page, { from: 'top' });
                    const named = stops.map(nameOf);
                    expect(named.some((name) => name.startsWith(t('friends.accept', language)))).toBe(true);
                    expect(named.some((name) => name.startsWith(t('friends.remove', language)))).toBe(true);
                    expect(named.some((name) => name.startsWith(t('friends.unblock', language)))).toBe(true);
                    expect(faults(stops)).toEqual([]);
                    expect(await lowContrast(page, 'body')).toEqual([]);
                    expect(await axeViolations(page)).toEqual([]);

                    // The question: its stops stay inside the dialog, and it is named for the person it is about.
                    await page.locator('[data-testid^="friend-remove-"]').click();
                    await expect(page.getByTestId('friend-confirm')).toBeVisible();
                    const inside = await tabThrough(page, { from: 'dialog' });
                    expect(faults(inside)).toEqual([]);
                    expect(inside.filter((stop) => !stop.inDialog).map((stop) => stop.where)).toEqual([]);
                    expect(await lowContrast(page, 'dialog[open]')).toEqual([]);
                    expect(await axeViolations(page)).toEqual([]);
                    await context.close();
                });

                test(`the share sheet's friend form, ${where}: named, ringed and 44 px, contrast and axe`, async ({
                    browser,
                    baseURL,
                }) => {
                    needDatabase();
                    const context = await open(browser, baseURL!, owner, from(1));
                    const page = await context.newPage();
                    await openSheet(page, uuid, prefixOf(language));
                    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
                    // The share made in the setup is listed with its buttons, and the form (one friend to pick) is there too.
                    await expect(page.getByTestId('share-friend-shares').locator('li')).toHaveCount(1);
                    await expect(page.getByTestId('share-friends-form')).toBeVisible();

                    const stops = await tabThrough(page, { from: 'dialog' });
                    const found = stops.map((stop) => stop.where);
                    // A group of radio buttons is one stop (the chosen one); the arrow keys reach the other.
                    for (const want of [
                        'testid=share-friends-chosen',
                        'testid=share-friend-',
                        'testid=share-friends-hide',
                    ]) {
                        expect(
                            found.some((place) => place.includes(want)),
                            `${want} is a stop of the sheet: ${found.join(', ')}`,
                        ).toBe(true);
                    }
                    expect(found.some((place) => place.startsWith('testid=share-change-'))).toBe(true);
                    expect(found.some((place) => place.startsWith('testid=share-withdraw-'))).toBe(true);
                    expect(faults(stops)).toEqual([]);
                    expect(stops.filter((stop) => !stop.inDialog).map((stop) => stop.where)).toEqual([]);
                    expect(await lowContrast(page, 'dialog[open]')).toEqual([]);
                    expect(await axeViolations(page)).toEqual([]);

                    // The row's edit form, open.
                    await page.locator('[data-testid^="share-change-"]').click();
                    await expect(page.locator('[data-testid^="share-edit-save-"]')).toBeVisible();
                    expect(faults(await tabThrough(page, { from: 'dialog' }))).toEqual([]);
                    expect(await axeViolations(page)).toEqual([]);
                    await context.close();
                });

                test(`the finder's "Shared with me", ${where}: rows of ${TARGET} px, contrast and axe`, async ({
                    browser,
                    baseURL,
                }) => {
                    needDatabase();
                    const context = await open(browser, baseURL!, viewer, from(2));
                    const page = await context.newPage();
                    await openFinder(page, prefixOf(language));
                    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
                    const group = page.getByTestId('map-finder-shared');
                    await expect(group).toBeVisible();
                    await expect(group.locator('h3')).toHaveText(t('map.finder.shared', language));
                    await expect(group.getByTestId(`map-trip-${uuid}`)).toContainText(NAME);

                    const box = await group.getByTestId(`map-trip-${uuid}`).boundingBox();
                    expect(box!.height).toBeGreaterThanOrEqual(TARGET);
                    expect(await lowContrast(page, '[data-testid="map-finder"]')).toEqual([]);
                    expect(await axeViolations(page, '[data-testid="map-finder"]')).toEqual([]);

                    // The navbar's Friends, with its count (the request waiting) read as words by a screen reader, and the menu
                    // beside it, which stays inside a narrow phone.
                    await page.getByTestId('map-finder-close').click();
                    await page.setViewportSize({ width: 320, height: 640 });
                    await page.getByTestId('map-menu').click();
                    const menu = page.getByTestId('map-menu-dialog');
                    const bounds = await menu.boundingBox();
                    expect(bounds!.x).toBeGreaterThanOrEqual(0);
                    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320);
                    await page.keyboard.press('Escape');
                    const trigger = page.getByTestId('map-friends');
                    await expect(trigger).toHaveAccessibleName(
                        t('map.menu.friends', language) + ', ' + t('map.menu.badge_one', language, { count: '1' }),
                    );
                    await page.route('**/account/friends', async (route) => {
                        const response = await route.fetch();
                        const json = await response.json();
                        for (const row of json.friendships) row.user.name = 'M'.repeat(95);
                        await route.fulfill({ response, json });
                    });
                    await trigger.press('Enter');
                    await expect(page.getByTestId('friends-requests-in')).toBeVisible();
                    await expect(page.getByTestId('friends-settings')).toHaveAttribute(
                        'href',
                        `${prefixOf(language)}/profil`,
                    );
                    expect(
                        await page
                            .locator('dialog[open]')
                            .evaluate((element) => element.scrollWidth <= element.clientWidth),
                    ).toBe(true);
                    expect(faults(await tabThrough(page, { from: 'dialog' }))).toEqual([]);
                    expect(await axeViolations(page, '[data-testid="map-friends-panel"]')).toEqual([]);
                    const accepted = page.getByTestId('friends-list');
                    const more = accepted.locator('[data-testid^="friend-more-"]');
                    const remove = accepted.locator('[data-testid^="friend-remove-"]');
                    await expect(more).toHaveAttribute('aria-expanded', 'false');
                    await expect(remove).toBeHidden();
                    await more.press('Enter');
                    await expect(more).toHaveAttribute('aria-expanded', 'true');
                    await expect(remove).toBeVisible();
                    expect(faults(await tabThrough(page, { from: 'dialog' }))).toEqual([]);
                    await remove.click();
                    const confirmation = page.getByTestId('friend-confirm');
                    await expect(confirmation).toBeVisible();
                    expect(
                        await confirmation.evaluate((node) => {
                            const dialog = node.closest('dialog')!;
                            return (
                                dialog.scrollWidth <= dialog.clientWidth &&
                                dialog.querySelector('h2')!.textContent!.includes('M'.repeat(95))
                            );
                        }),
                    ).toBe(true);
                    await page.keyboard.press('Escape');
                    await expect(remove).toBeFocused();
                    await expect(more).toHaveAttribute('aria-expanded', 'true');
                    // Simulate only this tab's successful decline, keeping the shared accessibility fixture intact.
                    let answer!: () => void;
                    const answered = new Promise<void>((resolve) => (answer = resolve));
                    await page.route('**/account/friends/*/conditional', async (route) => {
                        await answered;
                        await route.fulfill({ status: 204 });
                    });
                    await page.locator('[data-testid^="friend-decline-"]').click();
                    // While the decline is out the link to the settings is a disabled button, with words longer than the phone.
                    const settings = page.getByTestId('friends-settings');
                    await expect(settings).toBeDisabled();
                    expect(
                        await settings.evaluate(
                            (node) => node.closest('dialog')!.scrollWidth <= node.closest('dialog')!.clientWidth,
                        ),
                    ).toBe(true);
                    answer();
                    const notice = page.getByTestId('friends-notice');
                    await expect(notice).toContainText('M'.repeat(95));
                    expect(
                        await notice.evaluate(
                            (node) =>
                                node.scrollWidth <= node.clientWidth &&
                                node.closest('dialog')!.scrollWidth <= node.closest('dialog')!.clientWidth,
                        ),
                    ).toBe(true);
                    await page.keyboard.press('Escape');
                    await expect(trigger).toBeFocused();
                    await page.getByTestId('map-menu').click();
                    const row = await page.getByTestId('map-menu-profile').boundingBox();
                    expect(row!.height).toBeGreaterThanOrEqual(TARGET);
                    expect(await axeViolations(page, '[data-testid="map-menu-dialog"]')).toEqual([]);
                    await context.close();
                });
            }
        });
});

test('Profile opens Friends with the two server lists and no repeated account reads', async ({ browser, baseURL }) => {
    needDatabase();
    const viewer = await person(browser, baseURL!);
    const { page } = viewer;
    await page.goto('/en/profil');
    const reads: string[] = [];
    page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (/^\/account\/(me|friends|blocks)$/.test(path)) reads.push(path);
    });
    await page.getByTestId('profile-friends').click();
    await expect(page.getByTestId('friends-list')).toBeVisible();
    expect(reads).toEqual([]);
    await viewer.context.close();
});

test('the friends page says at the field that a name is missing, and why the lists are gone', async ({
    browser,
    baseURL,
}) => {
    needDatabase();
    const viewer = await person(browser, baseURL!);
    const { page } = viewer;
    await page.goto('/venner');
    await page.getByTestId('friend-add-toggle').press('Enter');
    const field = page.getByTestId('friends-add-field');
    await expect(field).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(field).toHaveAccessibleDescription(t('friends.name_required'));
    await expect(field).toHaveAttribute('aria-invalid', 'true');
    await expect(field).toBeFocused();
    await judge(page, '/venner (a name is missing)', { fewest: 5 });

    // Signed out elsewhere: the lists go, and the same region that said they were fetched says why.
    await viewer.context.clearCookies();
    await page.getByTestId('friends-refresh').press('Enter');
    await expect(page.getByRole('status').getByText(t('api.error.unauthenticated'))).toBeVisible();
    await expect(page.getByTestId('friends-sign-in')).toBeFocused();
    await judge(page, '/venner (signed out)');
    await viewer.context.close();
});

test('Settings waits for a pending standalone Ask before an Inertia visit and Back', async ({ browser, baseURL }) => {
    needDatabase();
    const sender = await person(browser, baseURL!);
    const recipient = await person(browser, baseURL!);
    const { page } = sender;
    await page.goto('/en/venner');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let writes = 0;
    await page.route('**/account/friends', async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        writes++;
        await gate;
        await route.continue();
    });
    await page.getByTestId('friend-add-toggle').click();
    await page.getByTestId('friends-add-field').fill(recipient.username);
    await page.getByTestId('friends-add').click();
    await expect.poll(() => writes).toBe(1);
    const settings = page.getByTestId('friends-settings');
    try {
        await settings.evaluate((element) => (element as HTMLElement).click());
        await expect(settings).toBeDisabled({ timeout: 2000 });
        await expect(page.getByTestId('friends-add')).toBeDisabled();
        await expect(page).toHaveURL(/\/en\/venner$/);
        // On a phone the disabled button's words wrap inside the screen.
        await page.setViewportSize({ width: 320, height: 640 });
        const box = (await settings.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(320);
    } finally {
        release();
    }
    await expect(page.getByTestId('friends-notice')).toHaveText(t('friends.request_sent', 'en', { name: NAME }));
    const visit = page.waitForRequest((request) => request.url().endsWith('/en/profil'));
    await settings.click();
    expect(await (await visit).headerValue('X-Inertia')).toBe('true');
    await expect(page).toHaveURL(/\/en\/profil$/);
    await page.goBack();
    await expect(page.getByTestId('friends-requests-out')).toContainText(recipient.username);
    expect(writes).toBe(1);
    await sender.context.close();
    await recipient.context.close();
});
