// The share sheet (`components/ShareSheet.vue`) in jsdom, over fake requests: it loads when it is opened, makes a link with what the
// form says (the account's settings are the form's start), shows the address and copies it, lists the links and withdraws one, shows
// the friends' shares read-only with the note, says what each refusal comes to, and discards old links on close. The
// requests' own shape is `tests/unit/shares.test.ts` and `account-api.test.ts`; the real server's is `tests/sharing.rs`.
import { dismissDialog } from './dialog';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { h, ref, type Component } from 'vue';
import { expectNoAutofill } from './autofill';
import ShareSheet from '../../resources/js/components/ShareSheet.vue';
import type { Reply } from '../../resources/js/record/sync';
import type { ShareApi } from '../../resources/js/trips/shares';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { easing, mountPage, mountVapor, nextTick } from './mount';

const link = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    kind: 'link',
    code: `Code${id}`.padEnd(22, 'x'),
    url: `https://example.test/t/Code${id}`.padEnd(40, 'x'),
    hide_ends_m: 200,
    gpx: false,
    created_at: '2026-12-01T10:00:00Z',
    expires_at: '2027-01-01T10:00:00Z',
    ...extra,
});
const friend = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    kind: 'friend',
    hide_ends_m: 0,
    gpx: true,
    created_at: '2026-12-01T10:00:00Z',
    expires_at: null,
    friend: { id: 12, name: 'Ola', username: 'ola' },
    ...extra,
});
/** A friendship as `GET friends` has it. */
const friendship = (id: number, name: string, state = 'accepted') => ({
    id,
    state,
    direction: 'outgoing',
    user: { name, username: name.toLowerCase() },
    created_at: '2026-12-01T10:00:00Z',
});

function fakeApi(shares: unknown[] = [], settings: Record<string, unknown> = {}, friendships: unknown[] = []) {
    const api = {
        shares: vi.fn(async (): Promise<Reply> => ({ status: 200, body: { shares } })),
        makeShare: vi.fn(async (): Promise<Reply> => ({
            status: 201,
            body: { shares: [link('new', { hide_ends_m: 500, gpx: true })] },
        })),
        changeShare: vi.fn(async (): Promise<Reply> => ({
            status: 200,
            body: { share: friend('f1', { gpx: false }) },
        })),
        withdrawShare: vi.fn(async (): Promise<Reply> => ({ status: 204 })),
        me: vi.fn(async (): Promise<Reply> => ({ status: 200, body: { settings } })),
        friends: vi.fn(async (): Promise<Reply> => ({ status: 200, body: { friendships } })),
    } satisfies ShareApi;
    return api;
}

beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
});
afterEach(() => vi.unstubAllGlobals());

const settle = async () => {
    for (let i = 0; i < 8; i++) await nextTick();
};
const q = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const field = <T extends HTMLElement>(host: HTMLElement, id: string) => q(host, id) as T;

async function open(api: ShareApi, messages: Record<string, string> = nb, locale = 'nb') {
    const host = mountVapor(ShareSheet, { uuid: 'u1', open: true, api }, { messages, locale });
    await settle();
    return host;
}
/** Presses "Withdraw" of a link and answers the question with yes. */
async function withdrawLink(host: HTMLElement, id: string) {
    field(host, `share-withdraw-${id}`).click();
    await settle();
    field(host, 'share-withdraw-yes').click();
    await settle();
}
async function choose(select: HTMLSelectElement, value: string) {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
}

describe('opening', () => {
    it('applies late verified settings to untouched fields without undoing a choice', async () => {
        const api = fakeApi([], { share_hide_ends_m: 1000, share_gpx: true, share_link_days: 7 }, [
            friendship(12, 'Ola'),
        ]);
        api.me.mockResolvedValueOnce({ status: 500 });
        const host = await open(api);
        await choose(field(host, 'share-hide'), '500');
        window.dispatchEvent(new Event('turlink:shares'));
        await settle();
        expect(field<HTMLSelectElement>(host, 'share-hide').value).toBe('500');
        expect(field<HTMLSelectElement>(host, 'share-friends-hide').value).toBe('1000');
        expect(field<HTMLInputElement>(host, 'share-gpx').checked).toBe(true);
        expect(field<HTMLSelectElement>(host, 'share-expiry').value).toBe('7');
    });
    it('keeps verified defaults if settings fail during uncertain write recovery', async () => {
        const api = fakeApi([], { share_hide_ends_m: 1000, share_gpx: false, share_link_days: 1 }, [
            friendship(12, 'Ola'),
        ]);
        const host = await open(api);
        api.makeShare.mockResolvedValueOnce({ status: 0 });
        api.me.mockResolvedValueOnce({ status: 500 });
        field(host, 'share-make').click();
        await settle();
        expect(field<HTMLSelectElement>(host, 'share-hide').value).toBe('1000');
        expect(field<HTMLSelectElement>(host, 'share-friends-hide').value).toBe('1000');
        expect(field<HTMLSelectElement>(host, 'share-expiry').value).toBe('1');
    });
    it('keeps a timed-out write unavailable until the current links are checked', async () => {
        const api = fakeApi();
        api.makeShare.mockResolvedValue({ status: 0 });
        const host = await open(api);
        let release!: (r: Reply) => void;
        api.shares.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
        field(host, 'share-make').click();
        await settle();
        expect(q(host, 'share-make')).toBeNull();
        release({ status: 200, body: { shares: [link('new')] } });
        await settle();
        expect(q(host, 'share-withdraw-new')).not.toBeNull();
        expect(api.makeShare).toHaveBeenCalledTimes(1);
    });
    it("loads the trip's shares and the account's settings, and starts the form from the settings", async () => {
        const api = fakeApi([], { share_hide_ends_m: 500, share_gpx: true, share_link_days: 7 });

        const host = await open(api);

        expect(api.shares).toHaveBeenCalledWith('u1');
        expect(api.me).toHaveBeenCalledTimes(1);
        expect(field<HTMLSelectElement>(host, 'share-hide').value).toBe('500');
        expect(field<HTMLSelectElement>(host, 'share-expiry').value).toBe('7');
        expect(field<HTMLInputElement>(host, 'share-gpx').checked).toBe(true);
        expect(q(host, 'share-none')!.textContent!.trim()).toBe(nb['share.sheet.none']);
        // The sheet's first line speaks of both ways to share; the link's own line ("anyone can open it") is with the link's form.
        expect(host.textContent).toContain(nb['share.sheet.lead']);
        expect(q(host, 'share-link-intro')!.textContent!.trim()).toBe(nb['share.sheet.intro']);
    });

    it("adds the account's own default to the choices when it is none of them, so that the form shows what will be sent", async () => {
        const host = await open(fakeApi([], { share_hide_ends_m: 350, share_gpx: false, share_link_days: 14 }));

        const hide = field<HTMLSelectElement>(host, 'share-hide');
        expect([...hide.options].map((option) => option.value)).toEqual(['0', '200', '350', '500', '1000']);
        expect(hide.value).toBe('350');
        expect(field<HTMLSelectElement>(host, 'share-expiry').value).toBe('14');
    });

    it('says the links could not be fetched, in an alert, and offers no form', async () => {
        const api = fakeApi();
        api.shares.mockResolvedValue({ status: 500 });

        const host = await open(api);

        expect(q(host, 'share-load-failed')!.getAttribute('role')).toBe('alert');
        // It speaks of what was shared, links and friends alike, not of links only.
        expect(q(host, 'share-load-failed')!.textContent!.trim()).toBe(nb['share.sheet.load_failed_all']);
        expect(q(host, 'share-make')).toBeNull();
    });

    it('offers a Retry button after a failed load, which asks again and shows the form when it works', async () => {
        const api = fakeApi([link('a')]);
        api.shares.mockResolvedValueOnce({ status: 500 });
        const host = await open(api);
        expect(q(host, 'share-retry')!.textContent!.trim()).toBe(nb['share.sheet.retry']);

        q(host, 'share-retry')!.click();
        await settle();

        expect(api.shares).toHaveBeenCalledTimes(2);
        expect(q(host, 'share-load-failed')).toBeNull();
        expect(q(host, 'share-make')).not.toBeNull();
        expect(q(host, 'share-withdraw-a')).not.toBeNull();
        // The button went with the failure, and the focus did not go with it.
        expect(document.activeElement).toBe(q(host, 'share-expiry'));
    });

    it('names the link that "Withdraw" belongs to, by its end', async () => {
        const url = (end: string) => ({ url: `https://example.test/t/ExampleCode${end}` });
        const host = await open(fakeApi([link('a', url('AbCd')), link('b', url('EfGh'))]));
        const names = ['a', 'b'].map((id) => q(host, `share-withdraw-${id}`)!.textContent!.replace(/\s+/g, ' ').trim());
        const words = `${nb['share.sheet.withdraw']} ${nb['share.sheet.withdraw_link']}`;
        expect(names).toEqual(['AbCd', 'EfGh'].map((end) => words.replace('{end}', end)));
    });

    it('says in words that it is reading while it reads, in a status region, and not just an ellipsis', async () => {
        const api = fakeApi();
        let finish: (reply: Reply) => void = () => {};
        api.shares.mockReturnValue(new Promise<Reply>((resolve) => (finish = resolve)));
        const host = mountVapor(ShareSheet, { uuid: 'u1', open: true, api }, { messages: nb, locale: 'nb' });
        await settle();

        expect(q(host, 'share-loading')!.textContent!.trim()).toBe(nb['share.sheet.loading_all']);
        // A region that comes with its words is passed over by many screen readers, and a quick answer needs no words.
        const said = q(host, 'share-said')!;
        expect([said.getAttribute('role'), said.textContent!.trim()]).toEqual(['status', '']);
        await vi.waitFor(() => expect(said.textContent!.trim()).toBe(nb['share.sheet.loading_all']), 2000);

        finish({ status: 200, body: { shares: [] } });
        await settle();
        expect(q(host, 'share-loading')).toBeNull();
        expect(said.textContent!.trim()).toBe('');
    });

    it.each([
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ])('has the loading and retry words in every language (%s)', (_code, language) => {
        const messages: Record<string, string> = language;
        for (const key of [
            'share.sheet.loading_all',
            'share.sheet.load_failed_all',
            'share.sheet.lead',
            'share.sheet.retry',
            'share.sheet.friend_withdrawn',
            'share.sheet.friend_not_made',
            'share.sheet.friend_not_changed',
            'share.sheet.friend_not_withdrawn',
            'share.sheet.not_withdrawn',
        ]) {
            expect(messages[key], key).toBeTruthy();
            expect(messages[key]).not.toBe(key);
        }
    });
});

describe('making a link', () => {
    it('sends what the form says, shows the new address with a copy button and lists it first', async () => {
        const api = fakeApi([link('old')]);
        const host = await open(api);
        await choose(field(host, 'share-hide'), '500');
        await choose(field(host, 'share-expiry'), 'never');
        const gpx = field<HTMLInputElement>(host, 'share-gpx');
        gpx.checked = true;
        gpx.dispatchEvent(new Event('change', { bubbles: true }));

        field(host, 'share-make').click();
        await settle();

        expect(api.makeShare).toHaveBeenCalledWith('u1', {
            kind: 'link',
            hide_ends_m: 500,
            gpx: true,
            expires_in_days: null,
        });
        expectNoAutofill(field<HTMLInputElement>(host, 'share-url'));
        expect(field<HTMLInputElement>(host, 'share-url').value).toContain('https://example.test/t/Codenew');
        expect(q(host, 'share-notice')!.textContent).toBe(nb['share.sheet.made']);
        const rows = [...host.querySelectorAll('[data-testid="share-links"] li')];
        expect(rows.map((row) => row.getAttribute('data-share'))).toEqual(['new', 'old']);
    });

    it('copies the address, and says so; where the clipboard refuses it says to select the text', async () => {
        const write = vi.fn(async () => {});
        vi.stubGlobal('navigator', { clipboard: { writeText: write } });
        const host = await open(fakeApi());
        field(host, 'share-make').click();
        await settle();

        field(host, 'share-copy').click();
        await settle();

        expect(write).toHaveBeenCalledWith(field<HTMLInputElement>(host, 'share-url').value);
        const toast = q(host, 'share-copied-toast');
        expect(toast?.textContent?.trim()).toBe(nb['share.sheet.copied']);
        expect(toast?.closest('dialog[open] [role="status"]')).not.toBeNull();
        expect(q(host, 'share-copy-note')?.textContent?.trim()).toBe('');

        write.mockRejectedValue(new Error('denied'));
        field(host, 'share-copy').click();
        await settle();
        expect(q(host, 'share-copied-toast')).toBeNull();
        expect(q(host, 'share-copy-note')!.textContent!.trim()).toBe(nb['share.sheet.copy_failed']);
    });

    it('keeps the latest confirmation when an earlier clipboard prompt is denied', async () => {
        let deny!: () => void;
        const writeText = vi.fn(async () => {});
        writeText.mockImplementationOnce(() => new Promise<void>((_, reject) => (deny = reject)));
        vi.stubGlobal('navigator', { clipboard: { writeText } });
        const host = await open(fakeApi());
        field(host, 'share-make').click();
        await settle();
        field(host, 'share-copy').click();
        field(host, 'share-copy').click();
        await settle();
        deny();
        await settle();
        expect(q(host, 'share-copied-toast')?.textContent?.trim()).toBe(nb['share.sheet.copied']);
        expect(q(host, 'share-copy-note')?.textContent?.trim()).toBe('');
    });

    it('ignores a late clipboard result after withdrawing the link', async () => {
        let finish!: () => void;
        const writeText = () => new Promise<void>((resolve) => (finish = resolve));
        vi.stubGlobal('navigator', { clipboard: { writeText } });
        const host = await open(fakeApi());
        field(host, 'share-make').click();
        await settle();
        field(host, 'share-copy').click();
        await withdrawLink(host, 'new');
        finish();
        await settle();
        expect(q(host, 'share-made')).toBeNull();
        expect(q(host, 'share-copied-toast')).toBeNull();
    });

    it.each([
        [{ status: 422, body: { message: 'api.error.trip_running' } }, 'share.sheet.running'],
        [{ status: 429 }, 'share.sheet.too_many'],
        [{ status: 500 }, 'share.sheet.uncertain'],
        [{ status: 0 }, 'share.sheet.uncertain'],
    ])('tells a refusal (%j) in an alert and shows no address', async (reply, key) => {
        const api = fakeApi();
        api.makeShare.mockResolvedValue(reply as Reply);
        const host = await open(api);

        field(host, 'share-make').click();
        await settle();

        expect(q(host, 'share-error')!.textContent).toBe(nb[key as keyof typeof nb]);
        expect(q(host, 'share-error')!.getAttribute('role')).toBe('alert');
        expect(q(host, 'share-notice')!.textContent).toBe('');
        expect(q(host, 'share-made')).toBeNull();
    });

    it('does not make a second link while one is on its way', async () => {
        const api = fakeApi();
        let answer: (reply: Reply) => void = () => {};
        api.makeShare.mockImplementation(() => new Promise<Reply>((resolve) => (answer = resolve)));
        const host = await open(api);

        field(host, 'share-make').click();
        await settle();

        expect(field<HTMLButtonElement>(host, 'share-make').disabled).toBe(true);
        field(host, 'share-make').click();
        await settle();
        expect(api.makeShare).toHaveBeenCalledTimes(1);
        answer({ status: 201, body: { shares: [link('new')] } });
        await settle();
        expect(field<HTMLButtonElement>(host, 'share-make').disabled).toBe(false);
    });
});

describe('the links', () => {
    it('describes each in one line: what it hides, the GPX and when it ends', async () => {
        const host = await open(
            fakeApi([
                link('a', { hide_ends_m: 0, gpx: true, expires_at: null }),
                link('b', { hide_ends_m: 500, gpx: false }),
            ]),
            en,
            'en',
        );

        const rows = [...host.querySelectorAll('[data-testid="share-links"] li')].map((row) => row.textContent!);
        expect(rows[0]).toContain('Hides nothing · GPX can be downloaded · Never expires');
        expect(rows[1]).toContain('Hides 500 m at each end · No GPX · Expires ');
    });

    it('asks before a link is withdrawn, naming it by its end, and does nothing until the answer is yes', async () => {
        const api = fakeApi([link('a'), link('b', { url: 'https://example.test/t/ExampleCodeEfGh' })]);
        const host = await open(api);

        field(host, 'share-withdraw-b').click();
        await settle();
        const question = q(host, 'share-withdraw-question')!;
        const dialog = question.closest('dialog')!;
        expect(dialog.open).toBe(true);
        expect(dialog.querySelector('h2')!.textContent).toBe(nb['share.sheet.withdraw_title'].replace('{end}', 'EfGh'));
        expect(question.textContent).toContain(nb['share.sheet.withdraw_ask']);
        expect(api.withdrawShare).not.toHaveBeenCalled();

        field(host, 'share-withdraw-no').click();
        await settle();
        expect(dialog.open).toBe(false);
        expect(api.withdrawShare).not.toHaveBeenCalled();
        expect(q(host, 'share-withdraw-b')).not.toBeNull();
    });

    it('withdraws one, which goes from the list, and says it no longer works', async () => {
        const api = fakeApi([link('a'), link('b')]);
        const host = await open(api);

        await withdrawLink(host, 'a');

        expect(api.withdrawShare).toHaveBeenCalledWith('u1', 'a');
        expect(q(host, 'share-withdraw-a')).toBeNull();
        expect(q(host, 'share-withdraw-b')).not.toBeNull();
        expect(q(host, 'share-notice')!.textContent).toBe(nb['share.sheet.withdrawn']);
    });

    it('lets a withdrawn link ease out where it stood, out of reach, before "none" takes the place of the last', async () => {
        const host = await open(fakeApi([link('a')]));
        const motion = easing();
        try {
            await withdrawLink(host, 'a');
            const row = host.querySelector('[data-share="a"]')!;
            expect(row.hasAttribute('inert')).toBe(true);
            expect(q(host, 'share-none')).toBeNull();
            expect(q(host, 'share-notice')!.textContent).toBe(nb['share.sheet.withdrawn']);
            await motion.end();
            expect(row.isConnected).toBe(false);
            expect(q(host, 'share-none')).not.toBeNull();
        } finally {
            motion.stop();
        }
    });

    it('moves the focus to the links heading when the button that was pressed goes, so that it does not drop to the page', async () => {
        const host = await open(fakeApi([link('a'), link('b')]));
        const button = field(host, 'share-withdraw-a');
        button.focus();
        expect(document.activeElement).toBe(button);

        await withdrawLink(host, 'a');

        expect(q(host, 'share-withdraw-a')).toBeNull();
        expect(document.activeElement).toBe(host.querySelector('#share-links-title'));
        // The heading takes the focus by script only: it is not a stop of the Tab key.
        expect(host.querySelector('#share-links-title')!.getAttribute('tabindex')).toBe('-1');
    });

    it('leaves the focus on the button when the withdrawal fails, so that it can be pressed again', async () => {
        const api = fakeApi([link('a')]);
        api.withdrawShare.mockResolvedValue({ status: 403 });
        const host = await open(api);
        const button = field(host, 'share-withdraw-a');
        button.focus();

        await withdrawLink(host, 'a');

        expect(q(host, 'share-withdraw-a')).not.toBeNull();
        expect(document.activeElement).toBe(button);
    });

    it('takes the address away when the link just made is withdrawn', async () => {
        const host = await open(fakeApi());
        field(host, 'share-make').click();
        await settle();
        expect(q(host, 'share-made')).not.toBeNull();

        await withdrawLink(host, 'new');

        expect(q(host, 'share-made')).toBeNull();
    });
});

describe('sharing with friends', () => {
    const allFriends = (id: string) => ({ ...friend(id), kind: 'all_friends', friend: undefined });
    const tick = async (box: HTMLInputElement, on = true) => {
        box.checked = on;
        box.dispatchEvent(new Event('change', { bubbles: true }));
        await settle();
    };
    const twoFriends = [friendship(12, 'Ola'), friendship(15, 'Kari'), friendship(16, 'Pia', 'pending')];

    it('lists the shares with friends with what each hides and allows, and a Change and a Withdraw button named for the friend', async () => {
        const host = await open(fakeApi([friend('f1'), allFriends('f2')], {}, twoFriends));

        const section = q(host, 'share-friends')!;
        expect(section.textContent).toContain('Ola (@ola)');
        expect(section.textContent).toContain(nb['share.sheet.friend_all']);
        expect(section.textContent).toContain('Skjuler ingenting · GPX kan lastes ned');
        // A friend's share has no expiry line.
        expect(section.textContent).not.toContain(nb['share.sheet.item_never']);
        expect(q(host, 'share-withdraw-f1')!.textContent).toContain('Ola (@ola)');
        expect(q(host, 'share-change-f2')!.textContent).toContain(nb['share.sheet.friend_all']);
        expect(q(host, 'share-none')).not.toBeNull();
    });

    it('offers only the accepted friends, and makes the button wait for a choice', async () => {
        const host = await open(fakeApi([], {}, twoFriends));

        expect(q(host, 'share-friend-12')).not.toBeNull();
        expect(q(host, 'share-friend-15')).not.toBeNull();
        // A request that was not answered is no friend to share with.
        expect(q(host, 'share-friend-16')).toBeNull();
        expect(field<HTMLButtonElement>(host, 'share-friends-make').disabled).toBe(true);

        await tick(field(host, 'share-friend-15'));
        expect(field<HTMLButtonElement>(host, 'share-friends-make').disabled).toBe(false);
        await tick(field(host, 'share-friend-15'), false);
        expect(field<HTMLButtonElement>(host, 'share-friends-make').disabled).toBe(true);
    });

    it('shares with the chosen friends with the settings the form starts from, and lists the new share first', async () => {
        const api = fakeApi([friend('old')], { share_hide_ends_m: 500, share_gpx: true }, twoFriends);
        api.makeShare.mockResolvedValue({
            status: 201,
            body: {
                shares: [
                    friend('n1', { hide_ends_m: 500, gpx: true, friend: { id: 15, name: 'Kari', username: 'kari' } }),
                ],
            },
        });
        const host = await open(api);
        expect(field<HTMLSelectElement>(host, 'share-friends-hide').value).toBe('500');
        expect(field<HTMLInputElement>(host, 'share-friends-gpx').checked).toBe(true);
        await tick(field(host, 'share-friend-15'));

        field(host, 'share-friends-make').focus();
        field(host, 'share-friends-make').click();
        await settle();

        expect(api.makeShare).toHaveBeenCalledWith('u1', {
            kind: 'friend',
            expected_grants: 'none',
            friends: [15],
            hide_ends_m: 500,
            gpx: true,
        });
        expect(q(host, 'share-friends-notice')!.textContent).toBe(nb['share.sheet.friends_made']);
        const rows = [...host.querySelectorAll('[data-testid="share-friend-shares"] li')];
        expect(rows.map((row) => row.getAttribute('data-share'))).toEqual(['n1', 'old']);
        // The choice is cleared: a second press would need a new one.
        expect(field<HTMLButtonElement>(host, 'share-friends-make').disabled).toBe(true);
        // ... and so the button that was pressed waits, and a disabled button cannot keep the focus: it goes to the friends' heading,
        // inside the dialog, where the notice is read, and not to the page behind it.
        expect(document.activeElement).toBe(host.querySelector('#share-friends-title'));
    });

    it('keeps the focus on the button of a share that was refused, which is enabled again for another try', async () => {
        const api = fakeApi([], {}, twoFriends);
        api.makeShare.mockResolvedValue({ status: 403 });
        const host = await open(api);
        await tick(field(host, 'share-friend-12'));
        field(host, 'share-friends-make').focus();

        field(host, 'share-friends-make').click();
        await settle();

        expect(q(host, 'share-friends-error')!.textContent).toBe(nb['share.sheet.friend_not_made']);
        expect(field<HTMLButtonElement>(host, 'share-friends-make').disabled).toBe(false);
        expect(document.activeElement).toBe(q(host, 'share-friends-make'));
    });

    it('without a connection says so and puts the focus on the one button that is left', async () => {
        const api = fakeApi([], {}, twoFriends);
        const host = await open(api);
        await tick(field(host, 'share-friend-12'));
        field(host, 'share-friends-make').focus();
        api.makeShare.mockResolvedValue({ status: 0 });
        api.shares.mockResolvedValue({ status: 0 });
        field(host, 'share-friends-make').click();
        await settle();

        expect(q(host, 'share-error')!.textContent).toBe(nb['share.sheet.uncertain']);
        expect(document.activeElement).toBe(q(host, 'share-retry'));
    });

    it('says in the friends\' own words that a share was not made, changed or withdrawn, never "the link"', async () => {
        const made = fakeApi([], {}, twoFriends);
        made.makeShare.mockResolvedValue({ status: 403 });
        const host = await open(made);
        await tick(field(host, 'share-friend-12'));
        field(host, 'share-friends-make').click();
        await settle();
        expect(q(host, 'share-friends-error')!.textContent).toBe(nb['share.sheet.friend_not_made']);

        const withdrawn = fakeApi([friend('f1')], {}, twoFriends);
        withdrawn.withdrawShare.mockResolvedValue({ status: 403 });
        const second = await open(withdrawn);
        field(second, 'share-withdraw-f1').click();
        await settle();
        expect(q(second, 'share-friends-error')!.textContent).toBe(nb['share.sheet.friend_not_withdrawn']);
        expect(q(second, 'share-withdraw-f1')).not.toBeNull();

        // A link's own failure speaks of the link that was not withdrawn, never of one that could not be made.
        const link403 = fakeApi([link('a')]);
        link403.withdrawShare.mockResolvedValue({ status: 403 });
        const third = await open(link403);
        await withdrawLink(third, 'a');
        expect(q(third, 'share-error')!.textContent).toBe(nb['share.sheet.not_withdrawn']);
        expect(q(third, 'share-error')!.getAttribute('role')).toBe('alert');
        expect(q(third, 'share-notice')!.textContent).toBe('');
        expect(q(third, 'share-withdraw-a')).not.toBeNull();
    });

    it('shares with every friend, which needs no choice and says nothing about whom', async () => {
        const api = fakeApi([], {}, twoFriends);
        api.makeShare.mockResolvedValue({ status: 201, body: { shares: [allFriends('all')] } });
        const host = await open(api);

        const every = field<HTMLInputElement>(host, 'share-friends-every');
        await tick(every);
        expect(q(host, 'share-friend-picker')).toBeNull();
        field(host, 'share-friends-make').click();
        await settle();

        expect(api.makeShare).toHaveBeenCalledWith('u1', {
            kind: 'all_friends',
            expected_grants: 'none',
            hide_ends_m: 200,
            gpx: false,
        });
        expect(q(host, 'share-friend-shares')!.textContent).toContain(nb['share.sheet.friend_all']);
    });

    it('replaces a share made again for the same friend instead of listing it twice', async () => {
        const api = fakeApi([friend('f1')], {}, twoFriends);
        api.makeShare.mockResolvedValue({
            status: 201,
            body: { shares: [friend('f1', { hide_ends_m: 1000, gpx: false })] },
        });
        const host = await open(api);
        await tick(field(host, 'share-friend-12'));

        field(host, 'share-friends-make').click();
        await settle();

        const rows = host.querySelectorAll('[data-testid="share-friend-shares"] li');
        expect(rows).toHaveLength(1);
        // The thousands separator of Bokmål is a no-break space.
        expect(rows[0]!.textContent).toMatch(/Skjuler 1\s000 m i hver ende/);
    });

    it.each(['gone', 'not_friends'])(
        'rechecks the picker and edit on a %s refusal without a socket',
        async (reason) => {
            const api = fakeApi([friend('f1')], {}, twoFriends);
            const host = await open(api);
            await tick(field(host, 'share-friend-12'));
            field(host, 'share-change-f1').click();
            await settle();
            api.shares.mockResolvedValue({ status: 200, body: { shares: [] } });
            api.friends.mockResolvedValue({ status: 200, body: { friendships: [] } });
            if (reason === 'gone') {
                api.changeShare.mockResolvedValue({ status: 404 });
                field(host, 'share-edit-save-f1').click();
            } else {
                api.makeShare.mockResolvedValue({
                    status: 422,
                    body: { errors: { 'friends.0': ['api.error.not_friends'] } },
                });
                field(host, 'share-friends-make').click();
            }
            await settle();
            expect(q(host, 'share-friend-12')).toBeNull();
            expect(q(host, 'share-edit-f1')).toBeNull();
            expect(api.friends).toHaveBeenCalledTimes(2);
            expect(api.shares).toHaveBeenCalledTimes(2);
            expect(q(host, 'share-error')).not.toBeNull();
        },
    );
    it('says a friend who is none any more in an alert, and keeps the form for another try', async () => {
        const api = fakeApi([], {}, twoFriends);
        api.makeShare.mockResolvedValue({
            status: 422,
            body: { message: 'api.error.not_friends', errors: { 'friends.0': ['api.error.not_friends'] } },
        });
        const host = await open(api);
        await tick(field(host, 'share-friend-12'));

        field(host, 'share-friends-make').click();
        await settle();

        expect(q(host, 'share-friends-error')!.textContent).toBe(nb['share.sheet.not_friends']);
        expect(q(host, 'share-friend-shares')).toBeNull();
        expect(field<HTMLInputElement>(host, 'share-friend-12').checked).toBe(true);
    });

    it('says there is nobody to share with, and links to the friends page, when there is no accepted friend', async () => {
        const host = await open(fakeApi([], {}, [friendship(16, 'Pia', 'pending')]));

        expect(q(host, 'share-friends-form')).toBeNull();
        expect(q(host, 'share-friends-none')!.textContent).toContain(nb['share.sheet.friends_none']);
        expect(q(host, 'share-friends-page')!.getAttribute('href')).toBe('/venner');
    });

    it('says the friends could not be read, and still offers the link', async () => {
        const api = fakeApi();
        api.friends.mockResolvedValue({ status: 500 });
        const host = await open(api);

        expect(q(host, 'share-friends-failed')!.textContent).toBe(nb['share.sheet.friends_failed']);
        expect(q(host, 'share-friends-failed')!.getAttribute('role')).toBe('alert');
        expect(q(host, 'share-friends-form')).toBeNull();
        expect(q(host, 'share-make')).not.toBeNull();
    });

    it('requires a renewed choice before replacing a grant changed by a passive refresh', async () => {
        const api = fakeApi([friend('f1')], {}, twoFriends);
        const host = await open(api);
        await tick(field(host, 'share-friend-12'));
        api.shares.mockResolvedValue({
            status: 200,
            body: { shares: [friend('f1', { hide_ends_m: 500, gpx: false })] },
        });
        window.dispatchEvent(new Event('turlink:shares'));
        await settle();
        expect(field<HTMLInputElement>(host, 'share-friend-12').checked).toBe(false);
        expect(field<HTMLButtonElement>(host, 'share-friends-make').disabled).toBe(true);
    });

    it('retires an edit when another tab tightens the same grant', async () => {
        const api = fakeApi([friend('f1', { hide_ends_m: 0, gpx: true })], {}, twoFriends);
        const host = await open(api);
        field(host, 'share-change-f1').click();
        await settle();
        expect(q(host, 'share-edit-f1')).not.toBeNull();
        api.shares.mockResolvedValue({
            status: 200,
            body: { shares: [friend('f1', { hide_ends_m: 500, gpx: false })] },
        });
        window.dispatchEvent(new Event('turlink:shares'));
        await settle();
        expect(q(host, 'share-edit-f1')).toBeNull();
    });

    it("changes a friend's share in its row with what it holds now, and puts the focus back on the Change button", async () => {
        const api = fakeApi([friend('f1', { hide_ends_m: 500, gpx: true })], {}, twoFriends);
        api.changeShare.mockResolvedValue({
            status: 200,
            body: { share: friend('f1', { hide_ends_m: 1000, gpx: false }) },
        });
        const host = await open(api);

        field(host, 'share-change-f1').click();
        await settle();
        expect(field<HTMLSelectElement>(host, 'share-edit-hide-f1').value).toBe('500');
        expect(field<HTMLInputElement>(host, 'share-edit-gpx-f1').checked).toBe(true);
        // The focus goes into the form that opened, on its first field.
        expect(document.activeElement).toBe(q(host, 'share-edit-hide-f1'));
        await choose(field(host, 'share-edit-hide-f1'), '1000');
        await tick(field(host, 'share-edit-gpx-f1'), false);
        field(host, 'share-edit-save-f1').click();
        await settle();

        expect(api.changeShare).toHaveBeenCalledWith('u1', 'f1', {
            hide_ends_m: 1000,
            gpx: false,
            expected_hide_ends_m: 500,
            expected_gpx: true,
        });
        expect(q(host, 'share-edit-f1')).toBeNull();
        expect(q(host, 'share-friends-notice')!.textContent).toBe(nb['share.sheet.changed']);
        expect(q(host, 'share-friend-shares')!.textContent).toMatch(/Skjuler 1\s000 m i hver ende · Ingen GPX/);
        expect(document.activeElement).toBe(q(host, 'share-change-f1'));
    });

    it('leaves the form open and says why when a change is refused, and cancelling asks nothing', async () => {
        const api = fakeApi([friend('f1')], {}, twoFriends);
        api.changeShare.mockResolvedValue({ status: 403 });
        const host = await open(api);

        field(host, 'share-change-f1').click();
        await settle();
        field(host, 'share-edit-save-f1').focus();
        field(host, 'share-edit-save-f1').click();
        await settle();
        expect(q(host, 'share-edit-f1')).not.toBeNull();
        expect(q(host, 'share-friends-error')!.textContent).toBe(nb['share.sheet.friend_not_changed']);
        // The refusal leaves Save enabled and the focus on it (it was never taken away while the request was out).
        expect(field<HTMLButtonElement>(host, 'share-edit-save-f1').disabled).toBe(false);
        expect(document.activeElement).toBe(q(host, 'share-edit-save-f1'));

        field(host, 'share-edit-cancel-f1').click();
        await settle();
        expect(q(host, 'share-edit-f1')).toBeNull();
        expect(api.changeShare).toHaveBeenCalledTimes(1);
        expect(document.activeElement).toBe(q(host, 'share-change-f1'));
    });

    it('withdraws a friend share, which goes from the list, and moves the focus to the friends heading', async () => {
        const api = fakeApi([friend('f1'), allFriends('f2')], {}, twoFriends);
        const host = await open(api);
        const button = field(host, 'share-withdraw-f1');
        button.focus();

        button.click();
        await settle();

        expect(api.withdrawShare).toHaveBeenCalledWith('u1', 'f1');
        expect(q(host, 'share-withdraw-f1')).toBeNull();
        expect(q(host, 'share-withdraw-f2')).not.toBeNull();
        expect(q(host, 'share-friends-notice')!.textContent).toBe(nb['share.sheet.friend_withdrawn']);
        expect(document.activeElement).toBe(host.querySelector('#share-friends-title'));
        expect(host.querySelector('#share-friends-title')!.getAttribute('tabindex')).toBe('-1');
    });
});

describe('closing', () => {
    async function sheet(api: ShareApi) {
        const shown = ref(true);
        const host = mountPage({
            render: () =>
                h(ShareSheet as Component, {
                    uuid: 'u1',
                    api,
                    open: shown.value,
                    onClose: () => (shown.value = false),
                }),
        });
        await settle();
        async function reopen(way: 'close' | 'escape' | 'backdrop' = 'close') {
            dismissDialog(host.querySelector('dialog')!, way);
            await settle();
            expect(host.querySelector('dialog[open]')).toBeNull();
            shown.value = true;
            await settle();
        }
        return { host, reopen };
    }
    it.each(['close', 'escape', 'backdrop'] as const)(
        'keeps refused and unsent settings after %s but drops old links and departed friends',
        async (way) => {
            const api = fakeApi([link('old')], {}, [friendship(12, 'Ola'), friendship(15, 'Kari')]);
            api.makeShare.mockResolvedValueOnce({ status: 403 });
            const { host, reopen } = await sheet(api);
            await choose(field(host, 'share-hide'), '500');
            await choose(field(host, 'share-expiry'), 'never');
            field(host, 'share-gpx').click();
            field(host, 'share-friend-12').click();
            field(host, 'share-friend-15').click();
            await choose(field(host, 'share-friends-hide'), '1000');
            field(host, 'share-make').click();
            await settle();
            api.shares.mockResolvedValue({ status: 200, body: { shares: [] } });
            api.friends.mockResolvedValue({ status: 200, body: { friendships: [friendship(12, 'Ola')] } });
            await reopen(way);
            expect(q(host, 'share-withdraw-old')).toBeNull();
            expect(field<HTMLSelectElement>(host, 'share-hide').value).toBe('500');
            expect(field<HTMLSelectElement>(host, 'share-expiry').value).toBe('never');
            expect(field<HTMLInputElement>(host, 'share-gpx').checked).toBe(true);
            expect(field<HTMLInputElement>(host, 'share-friend-12').checked).toBe(true);
            field(host, 'share-make').click();
            await settle();
            expect(q(host, 'share-url')).not.toBeNull();
            await reopen();
            expect(q(host, 'share-url')).toBeNull();
            expect(field<HTMLSelectElement>(host, 'share-hide').value).toBe('200');
            expect(field<HTMLSelectElement>(host, 'share-expiry').value).toBe('30');
            expect(field<HTMLInputElement>(host, 'share-gpx').checked).toBe(false);
            expect(field<HTMLSelectElement>(host, 'share-friends-hide').value).toBe('1000');
            api.makeShare.mockResolvedValueOnce({ status: 201, body: { shares: [friend('new')] } });
            field(host, 'share-friends-make').click();
            await settle();
            expect(api.makeShare).toHaveBeenLastCalledWith('u1', expect.objectContaining({ friends: [12] }));
            await reopen();
            expect(field<HTMLInputElement>(host, 'share-friend-12').checked).toBe(false);
            expect(field<HTMLSelectElement>(host, 'share-friends-hide').value).toBe('200');
        },
    );

    it('resumes an edit only for the same grant and clears it on explicit cancellation', async () => {
        const api = fakeApi([friend('f1')], {}, [friendship(12, 'Ola')]);
        const { host, reopen } = await sheet(api);
        field(host, 'share-friend-12').click();
        field(host, 'share-change-f1').click();
        await settle();
        await choose(field(host, 'share-edit-hide-f1'), '1000');
        await reopen();
        expect(field<HTMLSelectElement>(host, 'share-edit-hide-f1').value).toBe('1000');
        expect(field<HTMLInputElement>(host, 'share-friend-12').checked).toBe(true);
        field(host, 'share-edit-cancel-f1').click();
        await reopen();
        expect(q(host, 'share-edit-f1')).toBeNull();
        field(host, 'share-change-f1').click();
        await settle();
        expect(field<HTMLSelectElement>(host, 'share-edit-hide-f1').value).toBe('0');
        await choose(field(host, 'share-edit-hide-f1'), '1000');
        api.shares.mockResolvedValue({ status: 200, body: { shares: [friend('f1', { hide_ends_m: 500 })] } });
        await reopen();
        expect(q(host, 'share-edit-f1')).toBeNull();
        expect(field<HTMLInputElement>(host, 'share-friend-12').checked).toBe(false);
    });

    it('keeps deliberate choices after an uncertain write and failed reread without showing stale recipients', async () => {
        const api = fakeApi([friend('f1')], {}, [friendship(12, 'Ola')]);
        const { host, reopen } = await sheet(api);
        field(host, 'share-friend-12').click();
        await choose(field(host, 'share-friends-hide'), '500');
        api.makeShare.mockResolvedValueOnce({ status: 0 });
        api.shares.mockResolvedValueOnce({ status: 503 });
        field(host, 'share-friends-make').click();
        await settle();
        expect(q(host, 'share-load-failed')).toBeTruthy();
        expect(q(host, 'share-friend-12')).toBeNull();
        await reopen();
        expect(field<HTMLInputElement>(host, 'share-friend-12').checked).toBe(true);
        expect(field<HTMLSelectElement>(host, 'share-friends-hide').value).toBe('500');
    });
    it.each(['reopen', 'refresh'])(
        'waits for a successful friends read after a failed %s before reusing recipients',
        async (how) => {
            const api = fakeApi([], {}, [friendship(12, 'Ola'), friendship(15, 'Kari')]);
            const { host, reopen } = await sheet(api);
            field(host, 'share-friend-12').click();
            field(host, 'share-friend-15').click();
            const form = field(host, 'share-friends-form');
            api.friends.mockResolvedValueOnce({ status: 503 });
            if (how === 'reopen') await reopen();
            else window.dispatchEvent(new Event('turlink:shares'));
            await settle();
            expect(q(host, 'share-friends-failed')).toBeTruthy();
            expect(q(host, 'share-friends-form')).toBeNull();
            form.dispatchEvent(new Event('submit'));
            await settle();
            expect(api.makeShare).not.toHaveBeenCalled();
            api.friends.mockResolvedValueOnce({ status: 200, body: { friendships: [friendship(12, 'Ola')] } });
            await reopen();
            expect(field<HTMLInputElement>(host, 'share-friend-12').checked).toBe(true);
            field(host, 'share-friends-make').click();
            await settle();
            expect(api.makeShare).toHaveBeenCalledWith('u1', expect.objectContaining({ friends: [12] }));
        },
    );
    it('waits for an outstanding write before dismissing so an accepted link starts fresh', async () => {
        const api = fakeApi();
        const { host, reopen } = await sheet(api);
        const reply = Promise.withResolvers<Reply>();
        api.makeShare.mockReturnValueOnce(reply.promise);
        await choose(field(host, 'share-hide'), '500');
        field(host, 'share-make').click();
        dismissDialog(host.querySelector('dialog')!, 'escape');
        await settle();
        expect(host.querySelector('dialog[open]')).toBeTruthy();
        reply.resolve({ status: 201, body: { shares: [link('new')] } });
        await settle();
        await reopen();
        expect(field<HTMLSelectElement>(host, 'share-hide').value).toBe('200');
        expect(q(host, 'share-url')).toBeNull();
    });
    it('does not discard a later unsent choice when the previous link is accepted', async () => {
        const api = fakeApi();
        const { host, reopen } = await sheet(api);
        const reply = Promise.withResolvers<Reply>();
        api.makeShare.mockReturnValueOnce(reply.promise);
        field(host, 'share-make').click();
        await choose(field(host, 'share-hide'), '1000');
        reply.resolve({ status: 201, body: { shares: [link('new')] } });
        await settle();
        await reopen();
        expect(field<HTMLSelectElement>(host, 'share-hide').value).toBe('1000');
    });
    it('lets the parent decide when to close', async () => {
        const api = fakeApi();
        const host = mountVapor(ShareSheet, { uuid: 'u1', open: true, api }, { messages: nb });
        await settle();
        field(host, 'share-make').click();
        await settle();
        expect(q(host, 'share-made')).not.toBeNull();

        const dialog = host.querySelector('dialog')!;
        dialog.querySelector<HTMLButtonElement>('.modal-head button')!.click();
        await settle();

        // The parent owns `open`: it is told, and the sheet itself does not close behind its back.
        expect(api.shares).toHaveBeenCalledTimes(1);
    });
});

describe('the words', () => {
    it.each([
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ])("are the page's language (%s), and every control has a name", async (locale, messages) => {
        const host = await open(fakeApi([link('a')]), messages, locale);

        expect(host.querySelector('h2')!.textContent).toBe(messages['share.sheet.title']);
        const identity = { nb: 'navnet ditt', nn: 'namnet ditt', en: 'your name', es: 'tu nombre' };
        expect(q(host, 'share-link-intro')!.textContent).toContain(identity[locale as keyof typeof identity]);
        expect(q(host, 'share-make')!.textContent!.trim()).toBe(messages['share.sheet.make']);
        for (const control of host.querySelectorAll<HTMLElement>('select, input, button')) {
            const name =
                control.getAttribute('aria-label') ?? control.closest('label')?.textContent ?? control.textContent;
            expect(name!.trim(), control.outerHTML).not.toBe('');
        }
    });
});
