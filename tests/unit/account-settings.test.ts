// The account's settings that save themselves (`resources/js/account/settings.ts`): one change is one `PATCH /account/me` with that
// setting alone, one request at a time, and a refusal puts the saved value back with the server's reason.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { effectScope } from 'vue';
import { PRESET_DAYS, PRESET_HIDE, useSettings, withCurrent } from '../../resources/js/account/settings';

const replaceProp = vi.hoisted(() => vi.fn());
vi.mock('@inertiajs/vue3', () => ({ router: { replaceProp } }));

const SETTINGS = { share_hide_ends_m: 200, share_gpx: false, share_link_days: 30, accept_friend_requests: true };

/** The requests that are out or answered, each with the way to answer it. */
let sent: { url: string; init: RequestInit; body: unknown; answer: (response: Response | Error) => Promise<void> }[];
const settle = () => new Promise((resolve) => setTimeout(resolve));
const json = (status: number, body: unknown, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const saved = () => json(200, { settings: {} });

beforeEach(() => {
    sent = [];
    replaceProp.mockReset();
    document.cookie = 'XSRF-TOKEN=a%3Db';
    vi.stubGlobal(
        'fetch',
        (url: string, init: RequestInit) =>
            new Promise((resolve, reject) => {
                sent.push({
                    url,
                    init,
                    body: JSON.parse(init.body as string),
                    answer: (response) => {
                        if (response instanceof Error) reject(response);
                        else resolve(response);
                        return settle() as Promise<void>;
                    },
                });
            }),
    );
});
afterEach(() => vi.unstubAllGlobals());

const start = (settings: object = SETTINGS) => useSettings(settings as typeof SETTINGS, 7);

describe('the settings of an account', () => {
    it('shows a change at once and saves it alone, as the account the page was drawn for', async () => {
        const { shown, saves, change } = start();

        change('share_hide_ends_m', 500);

        expect(shown.share_hide_ends_m).toBe(500);
        expect(saves.value).toBe(0);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ url: '/account/me', body: { settings: { share_hide_ends_m: 500 } } });
        expect(sent[0]!.init).toMatchObject({
            method: 'PATCH',
            credentials: 'same-origin',
            // The request outlives the page: a person who presses and leaves has still chosen.
            keepalive: true,
            headers: { Accept: 'application/json', 'X-Expected-Account': '7', 'X-XSRF-TOKEN': 'a=b' },
        });
        await sent[0]!.answer(saved());
        expect(saves.value).toBe(1);
        expect(shown.share_hide_ends_m).toBe(500);
        // Back to the page shows what is saved, not what the page first came with.
        expect(replaceProp.mock.calls).toEqual([['settings', { ...SETTINGS, share_hide_ends_m: 500 }]]);
    });

    it('sends "for ever" as null, which an account without a number starts with', async () => {
        const never = start({ share_hide_ends_m: 200, share_gpx: false, accept_friend_requests: true });
        expect(never.shown.share_link_days).toBeNull();

        start().change('share_link_days', null);
        expect(sent[0]!.body).toEqual({ settings: { share_link_days: null } });
    });

    it('waits with a second change until the first is answered, and sends the last choice alone', async () => {
        const { shown, change } = start();
        change('share_hide_ends_m', 500);
        change('share_hide_ends_m', 0);
        change('share_hide_ends_m', 1000);
        change('share_gpx', true);
        expect(sent).toHaveLength(1);

        await sent[0]!.answer(saved());
        expect(sent.map((request) => request.body)).toEqual([
            { settings: { share_hide_ends_m: 500 } },
            { settings: { share_hide_ends_m: 1000 } },
        ]);
        await sent[1]!.answer(saved());
        expect(sent[2]!.body).toEqual({ settings: { share_gpx: true } });
        await sent[2]!.answer(saved());
        expect(sent).toHaveLength(3);
        expect(shown).toMatchObject({ share_hide_ends_m: 1000, share_gpx: true });
    });

    it('saves a switch that was turned back while the first press was out', async () => {
        const { shown, change } = start();
        change('share_gpx', true);
        change('share_gpx', false);

        await sent[0]!.answer(saved());
        expect(sent[1]!.body).toEqual({ settings: { share_gpx: false } });
        await sent[1]!.answer(saved());
        expect(shown.share_gpx).toBe(false);
    });

    it('puts the saved value back when it is refused, says why, and forgets the reason at the next try', async () => {
        const { shown, refused, saves, change } = start();
        change('share_hide_ends_m', 1000);
        await sent[0]!.answer(json(422, { message: 'api.error.out_of_range' }));

        expect(shown.share_hide_ends_m).toBe(200);
        expect(refused).toEqual({ share_hide_ends_m: 'api.error.out_of_range' });
        expect(saves.value).toBe(0);
        expect(replaceProp).not.toHaveBeenCalled();

        change('share_hide_ends_m', 500);
        expect(refused).toEqual({});
    });

    it.each([
        [
            'the refusal of the whole request',
            () => json(401, { message: 'api.error.unauthenticated' }),
            'api.error.unauthenticated',
        ],
        ['nothing it can read', () => new Response('<html>', { status: 502 }), 'error.generic'],
        ['no answer', () => new TypeError('Failed to fetch'), 'error.generic'],
    ])('says why on %s', async (_name, answer, reason) => {
        const { shown, refused, change } = start();
        change('accept_friend_requests', false);
        await sent[0]!.answer(answer());

        expect(shown.accept_friend_requests).toBe(true);
        expect(refused).toEqual({ accept_friend_requests: reason });
    });

    it('lets a newer choice speak for itself when the one before it fails', async () => {
        const { shown, refused, change } = start();
        change('share_hide_ends_m', 500);
        change('share_hide_ends_m', 0);
        await sent[0]!.answer(json(502, {}));

        expect(shown.share_hide_ends_m).toBe(0);
        expect(refused).toEqual({});
        await sent[1]!.answer(saved());
        expect(shown.share_hide_ends_m).toBe(0);
    });

    it('asks for the page again when another account has signed in to the browser meanwhile', async () => {
        const reload = vi.fn();
        vi.stubGlobal('location', { reload });
        const { saves, change } = start();
        change('share_gpx', true);
        change('share_link_days', 7);
        await sent[0]!.answer(json(412, {}, { 'x-account-mismatch': '1' }));

        expect(reload).toHaveBeenCalledTimes(1);
        expect(saves.value).toBe(0);
        expect(sent).toHaveLength(1);
    });

    it('still saves after the page is left, and leaves the next page’s props alone', async () => {
        const scope = effectScope();
        const { change } = scope.run(() => start())!;
        change('share_gpx', true);
        change('share_hide_ends_m', 0);
        scope.stop();

        await sent[0]!.answer(saved());
        expect(sent).toHaveLength(2);
        expect(replaceProp).not.toHaveBeenCalled();
    });

    it('offers the choices of the screens, and the account’s own value when the app set another', () => {
        expect(withCurrent(PRESET_HIDE, 200)).toEqual([0, 200, 500, 1000]);
        expect(withCurrent(PRESET_HIDE, 300)).toEqual([0, 200, 300, 500, 1000]);
        expect(withCurrent(PRESET_DAYS, null)).toEqual([1, 7, 30, 90, 365]);
    });
});
