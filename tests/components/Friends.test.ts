// The friends page (`pages/account/Friends.vue`) in jsdom, over a fake of the requests: the lists it starts from and their buttons, asking by
// username, answering a request, removing and blocking (each asks first), unblocking, the one refusal shown as the server's key says, and
// where the focus goes after each press. The model's rules are `tests/unit/friends.test.ts`; the server's are `tests/friends.rs` and
// `tests/friends_page.rs`; a real browser over the real server is `tests/browser/friends.spec.ts`.
import { clearAccountUpdates } from '../../resources/js/record/update-retry';
import { defineComponent, h, reactive } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { rememberAccount, rememberAccountId } from '../../resources/js/account';
import * as device from '../../resources/js/record/store';
import { accountOwner } from '../../resources/js/record/types';
import { expectNoAutofill } from './autofill';
import FriendInvitation from '../../resources/js/components/FriendInvitation.vue';
import Friends from '../../resources/js/pages/account/Friends.vue';
import type { Reply } from '../../resources/js/record/sync';
import { friendPositions } from '../../resources/js/trips/live-walk';
import type { LiveFriends } from '../../resources/js/trips/live-friends';
import type { Blocked, FriendsApi, Friendship } from '../../resources/js/trips/friends';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { easing, mountPage, nextTick, unmountPages } from './mount';

vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);

const LANGUAGES = [{ code: 'nb', name: 'Norsk bokmål', href: '/friends' }];
const MARI = { name: 'Mari Eksempel', username: 'mari', email: 'mari@example.com' };

const wire = (id: number, username: string, state = 'accepted', direction = 'outgoing') => ({
    id,
    state,
    direction,
    user: { name: `${username.toUpperCase()} Eksempel`, username },
    created_at: '2026-12-18T09:00:00.000Z',
});
const unavailable: Reply = {
    status: 422,
    body: { message: 'api.error.friend_unavailable', errors: { username: ['api.error.friend_unavailable'] } },
};

function fakeApi() {
    return {
        friends: vi.fn(async (): Promise<Reply> => ({ status: 200, body: { friendships: [] } })),
        blocks: vi.fn(async (): Promise<Reply> => ({ status: 200, body: { blocks: DEFAULT.blocks } })),
        ask: vi.fn(async (_name: string): Promise<Reply> => ({
            status: 201,
            body: { friendship: wire(30, 'nina', 'pending') },
        })),
        accept: vi.fn(async ({ id }: Friendship): Promise<Reply> => ({
            status: 200,
            body: { friendship: wire(id, 'petra') },
        })),
        endFriendship: vi.fn(async (_row: Friendship): Promise<Reply> => ({ status: 204 })),
        block: vi.fn(async ({ username: name }: Friendship): Promise<Reply> => ({
            status: 201,
            body: { block: { id: 5, user: { name: `${name} Eksempel`, username: name } } },
        })),
        unblock: vi.fn(async (_row: Blocked): Promise<Reply> => ({ status: 204 })),
    } satisfies FriendsApi;
}

const DEFAULT = {
    friendships: [
        wire(21, 'petra', 'pending', 'incoming'),
        wire(22, 'pelle', 'pending', 'outgoing'),
        wire(1, 'ola'),
        wire(2, 'kari'),
    ],
    blocks: [{ id: 3, user: { name: 'Bjørn Eksempel', username: 'bjorn' }, created_at: '2026-12-18T09:00:00.000Z' }],
};

beforeEach(() => {
    localStorage.removeItem('turlink-refresh-7');
    clearAccountUpdates(7);
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
});

const settle = async () => {
    for (let i = 0; i < 8; i++) await nextTick();
};
const q = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = async (host: HTMLElement, id: string) => {
    q(host, id)!.click();
    await settle();
};

function mount(
    api: FriendsApi,
    props: Record<string, unknown> = DEFAULT,
    messages: Record<string, string> = nb,
    locale = 'nb',
) {
    document.documentElement.dataset.friendsViewer = '7';
    const host = mountPage(
        Friends,
        { languages: LANGUAGES, viewerId: 7, auth: { user: MARI }, api, ...props },
        { locale, messages },
    );
    return host;
}
async function type(host: HTMLElement, text: string) {
    const input = q(host, 'friends-add-field') as HTMLInputElement;
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
}
async function submit(host: HTMLElement) {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
}

describe('the lists', () => {
    it("shows the requests that came, the requests that went, the friends and the blocked, each with its buttons and none of another list's", async () => {
        const host = mount(fakeApi());

        expect(host.querySelector('h1')!.textContent).toBe(nb['friends.title']);
        expect(q(host, 'friends-explain')!.textContent!.trim()).toBe(nb['friends.explain']);
        // A request that came: accept, decline, block. One that went: only to take it back. A friend: remove and block.
        expect(q(host, 'friend-accept-21')).not.toBeNull();
        expect(q(host, 'friend-decline-21')).not.toBeNull();
        expect(q(host, 'friend-block-21')).not.toBeNull();
        expect(q(host, 'friend-cancel-22')).not.toBeNull();
        expect(q(host, 'friend-accept-22')).toBeNull();
        expect(q(host, 'friend-block-22')).toBeNull();
        expect(q(host, 'friend-remove-1')).not.toBeNull();
        expect(q(host, 'friend-block-1')).not.toBeNull();
        expect(q(host, 'friend-accept-1')).toBeNull();
        expect(q(host, 'friend-unblock-3')).not.toBeNull();
        expect(q(host, 'friends-requests-in')!.textContent).toContain('PETRA Eksempel');
        expect(q(host, 'friends-list')!.textContent).toContain('@kari');
        expect(q(host, 'friends-blocked')!.textContent).toContain(nb['friends.blocked_note']);
    });

    it('leaves out a list with nobody in it, and says so for the friends', async () => {
        const host = mount(fakeApi(), { friendships: [], blocks: [] });

        expect(q(host, 'friends-requests-in')).toBeNull();
        expect(q(host, 'friends-requests-out')).toBeNull();
        expect(q(host, 'friends-blocked')).toBeNull();
        expect(q(host, 'friends-empty')!.textContent).toBe(nb['friends.empty']);
    });

    it('names each button for the person it is about, so that two rows are told apart by a screen reader', async () => {
        const host = mount(fakeApi());

        expect(q(host, 'friend-remove-1')!.textContent!.replace(/\s+/g, ' ').trim()).toBe(
            'Fjern venn OLA Eksempel @ola',
        );
        expect(q(host, 'friend-remove-2')!.textContent!.replace(/\s+/g, ' ').trim()).toBe(
            'Fjern venn KARI Eksempel @kari',
        );
        expect(q(host, 'friend-unblock-3')!.textContent).toContain('Bjørn Eksempel');
    });

    it('links to the profile settings, where a request is accepted or not', async () => {
        const host = mount(fakeApi());

        expect(q(host, 'friends-settings')!.getAttribute('href')).toBe('/profil');
    });
});

describe('asking by username', () => {
    it('opens the add form on request and returns focus to the toggle without losing a draft', async () => {
        const host = mount(fakeApi(), { friendships: [], blocks: [] });
        const toggle = q(host, 'friend-add-toggle')!;
        expect(toggle).not.toBeNull();
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(q(host, 'friends-add-field')).toBeNull();
        expect(q(host, 'friends-explain')).toBeNull();

        await press(host, 'friend-add-toggle');
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        expect(q(host, 'friends-explain')!.textContent!.trim()).toBe(nb['friends.explain']);
        expect(q(host, 'friends-explain')!.closest('form')).toBe(host.querySelector('form'));
        expect(document.activeElement).toBe(q(host, 'friends-add-field'));
        await type(host, 'draft');

        await press(host, 'friend-add-toggle');
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(q(host, 'friends-add-field')).toBeNull();
        expect(q(host, 'friends-explain')).toBeNull();
        expect(document.activeElement).toBe(toggle);

        await press(host, 'friend-add-toggle');
        expect((q(host, 'friends-add-field') as HTMLInputElement).value).toBe('draft');
        expect(document.activeElement).toBe(q(host, 'friends-add-field'));
    });

    it('sends the lower-case name, clears the draft and returns focus to the collapsed toggle', async () => {
        const api = fakeApi();
        const host = mount(api);
        await press(host, 'friend-add-toggle');
        expectNoAutofill(q(host, 'friends-add-field')!);
        await type(host, ' Nina ');
        q(host, 'friends-add')!.focus();

        await submit(host);

        expect(api.ask).toHaveBeenCalledWith('nina');
        expect(q(host, 'friends-notice')!.textContent!.trim()).toBe('Forespørselen til NINA Eksempel er sendt.');
        expect(q(host, 'friend-cancel-30')).not.toBeNull();
        expect(q(host, 'friends-add-field')).toBeNull();
        expect(q(host, 'friend-add-toggle')?.getAttribute('aria-expanded')).toBe('false');
        expect(document.activeElement).toBe(q(host, 'friend-add-toggle'));

        await press(host, 'friend-add-toggle');
        expect((q(host, 'friends-add-field') as HTMLInputElement).value).toBe('');
    });

    it('celebrates a sent request becoming a friendship once, even when the next list is identical', async () => {
        const api = fakeApi();
        const host = mount(api);
        expect(q(host, 'friend-accepted-toast')).toBeNull();
        await press(host, 'friend-add-toggle');
        await type(host, 'nina');
        await submit(host);
        api.friends.mockResolvedValue({ status: 200, body: { friendships: [wire(30, 'nina')] } });
        vi.useFakeTimers();
        try {
            await press(host, 'friends-refresh');
            expect(q(host, 'friend-accepted-toast')?.textContent).toContain(
                'NINA Eksempel godtok venneforespørselen din.',
            );
            expect(q(host, 'friend-accepted-toast')?.closest('[aria-hidden="true"]')).toBeNull();
            expect(q(host, 'friends-notice')?.textContent?.trim()).toBe('');
            await vi.advanceTimersByTimeAsync(5000);
            await settle();
            expect(q(host, 'friend-accepted-toast')).toBeNull();
            await press(host, 'friends-refresh');
            expect(q(host, 'friend-accepted-toast')).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not replay an acceptance after the list failed to refresh and recovered', async () => {
        const api = fakeApi();
        const host = mount(api);
        api.friends.mockResolvedValue({ status: 200, body: { friendships: [wire(22, 'pelle')] } });
        await press(host, 'friends-refresh');
        expect(q(host, 'friend-accepted-toast')).not.toBeNull();
        api.friends.mockResolvedValueOnce({ status: 503 });
        await press(host, 'friends-refresh');
        expect(q(host, 'friend-accepted-toast')).toBeNull();
        await press(host, 'friends-retry');
        expect(q(host, 'friend-accepted-toast')).toBeNull();
    });

    it('asks nothing for an empty field, and says at the field what is missing until something is typed', async () => {
        const api = fakeApi();
        const host = mount(api);
        await press(host, 'friend-add-toggle');
        const input = q(host, 'friends-add-field')!;
        q(host, 'friends-add')!.focus();

        await type(host, '  ');
        await submit(host);

        expect(api.ask).not.toHaveBeenCalled();
        const error = q(host, 'friends-error')!;
        expect(error.textContent).toBe(nb['friends.name_required']);
        expect(error.getAttribute('role')).toBe('alert');
        expect(input.getAttribute('aria-invalid')).toBe('true');
        expect(input.getAttribute('aria-describedby')).toBe(error.id);
        expect(document.activeElement).toBe(input);

        // The same answer again is a new alert, or it would not be read.
        await submit(host);
        expect(q(host, 'friends-error')).not.toBe(error);

        await type(host, 'n');
        expect(q(host, 'friends-error')).toBeNull();
        expect(input.getAttribute('aria-invalid')).toBeNull();
        // It was about the empty field alone, and is not said of what is written now.
        expect(q(host, 'friends-notice')!.textContent!.trim()).toBe('');
    });

    it('forgets what was missing when the form is closed, and has words for it from an older server too', async () => {
        const { 'friends.name_required': _, ...older } = nb;
        const host = mount(fakeApi(), DEFAULT, older);
        await press(host, 'friend-add-toggle');
        await submit(host);
        expect(q(host, 'friends-error')!.textContent).toBe(nb['account.error.username_required']);

        await press(host, 'friend-add-toggle');
        await press(host, 'friend-add-toggle');

        expect(q(host, 'friends-error')).toBeNull();
    });

    it.each([
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ])(
        "shows the one refusal in the page's language, as the server's key says, tied to the field (%s)",
        async (locale, messages) => {
            const api = fakeApi();
            api.ask.mockResolvedValue(unavailable);
            const host = mount(api, DEFAULT, messages, locale);
            await press(host, 'friend-add-toggle');
            await type(host, 'nobody_here');
            q(host, 'friends-add')!.focus();

            await submit(host);

            expect(q(host, 'friend-add-toggle')?.getAttribute('aria-expanded')).toBe('true');
            const error = q(host, 'friends-error')!;
            expect(error.textContent).toBe(messages['api.error.friend_unavailable']);
            expect(error.getAttribute('role')).toBe('alert');
            const input = q(host, 'friends-add-field')!;
            expect(input.getAttribute('aria-invalid')).toBe('true');
            expect(input.getAttribute('aria-describedby')).toBe('friends-error');
            // What was typed stays to be corrected, and the focus is in the field.
            expect((input as HTMLInputElement).value).toBe('nobody_here');
            expect(document.activeElement).toBe(input);
            expect(q(host, 'friends-notice')!.textContent!.trim()).toBe('');
        },
    );

    it('shows exactly the same page for every name the server refuses with the one answer (no way to tell them apart)', async () => {
        const seen = new Set<string>();
        for (const name of ['unknown_user', 'my_own_name', 'blocked_me', 'i_blocked', 'closed_to_requests']) {
            const api = fakeApi();
            api.ask.mockResolvedValue(unavailable);
            const host = mount(api);
            await press(host, 'friend-add-toggle');
            await type(host, name);
            await submit(host);
            // The typed name is the one thing that differs, and is the person's own text; nothing the page says depends on it.
            seen.add(host.querySelector('.friends-view')!.innerHTML.replace(name, 'NAME'));
            host.remove();
        }

        expect(seen.size).toBe(1);
    });

    it('takes the refusal away when the next try goes out', async () => {
        const api = fakeApi();
        api.ask.mockResolvedValueOnce(unavailable);
        const host = mount(api);
        await press(host, 'friend-add-toggle');
        await type(host, 'nobody_here');
        await submit(host);
        expect(q(host, 'friends-error')).not.toBeNull();

        await type(host, 'nina');
        await submit(host);

        expect(q(host, 'friends-error')).toBeNull();
        await press(host, 'friend-add-toggle');
        expect(q(host, 'friends-add-field')!.getAttribute('aria-invalid')).toBeNull();
    });
});

describe('answering a request', () => {
    it('accepts: the request becomes a friend in the list, and the focus goes to the line that says so', async () => {
        const api = fakeApi();
        const host = mount(api);
        q(host, 'friend-accept-21')!.focus();

        await press(host, 'friend-accept-21');

        expect(api.accept).toHaveBeenCalledWith(expect.objectContaining({ id: 21 }));
        expect(q(host, 'friends-requests-in')).toBeNull();
        expect(q(host, 'friend-remove-21')).not.toBeNull();
        expect(q(host, 'friends-notice')!.textContent!.trim()).toBe('Du og PETRA Eksempel er nå venner.');
        expect(document.activeElement).toBe(q(host, 'friends-notice'));
    });

    it('declines, and takes back a request that went, with the one verb, and the focus does not fall to the page', async () => {
        const api = fakeApi();
        const host = mount(api);

        await press(host, 'friend-decline-21');
        expect(api.endFriendship).toHaveBeenLastCalledWith(expect.objectContaining({ id: 21 }));
        expect(q(host, 'friends-notice')!.textContent!.trim()).toBe('Forespørselen fra PETRA Eksempel er avslått.');
        expect(document.activeElement).toBe(q(host, 'friends-notice'));

        await press(host, 'friend-cancel-22');
        expect(api.endFriendship).toHaveBeenLastCalledWith(expect.objectContaining({ id: 22 }));
        expect(q(host, 'friends-requests-out')).toBeNull();
        expect(document.activeElement).toBe(q(host, 'friends-notice'));
        expect(document.activeElement).not.toBe(document.body);
    });
});

describe('removing and blocking ask first', () => {
    it('removes a friend only after the question is answered yes, and says what the question is about', async () => {
        const api = fakeApi();
        const host = mount(api);

        await press(host, 'friend-remove-1');
        expect(api.endFriendship).not.toHaveBeenCalled();
        expect(host.querySelector('main dialog')!.hasAttribute('open')).toBe(true);
        expect(host.querySelector('main dialog h2')!.textContent).toBe('Fjerne OLA Eksempel (@ola)?');
        expect(q(host, 'friend-confirm')!.textContent).toContain('OLA Eksempel får ikke beskjed.');

        await press(host, 'friend-confirm-yes');

        expect(api.endFriendship).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
        expect(q(host, 'friend-remove-1')).toBeNull();
        expect(q(host, 'friends-notice')!.textContent!.trim()).toBe('OLA Eksempel er fjernet fra vennene dine.');
        expect(host.querySelector('main dialog')!.hasAttribute('open')).toBe(false);
        expect(document.activeElement).toBe(q(host, 'friends-notice'));
    });

    it('takes the name out of an open question at once when the page is put away, also when dialogs fade', async () => {
        const { stop } = easing();
        try {
            const host = mount(fakeApi());
            await press(host, 'friend-remove-1');
            expect(host.querySelector('main dialog h2')!.textContent).toContain('OLA Eksempel');

            window.dispatchEvent(new Event('pagehide'));
            await nextTick();
            expect(host.textContent).not.toContain('OLA Eksempel');
        } finally {
            stop();
        }
    });

    it('lets a row that goes ease out where it stood, out of reach, and the section with its last', async () => {
        const { end, stop } = easing();
        try {
            const host = mount(fakeApi());
            await press(host, 'friend-accept-21');
            const row = host.querySelector('[data-testid="friends-requests-in"] li')!;
            expect(row.textContent).toContain('PETRA Eksempel');
            expect([row.hasAttribute('inert'), q(host, 'friends-requests-in')!.hasAttribute('inert')]).toEqual([
                true,
                true,
            ]);
            // It is already in the list it went to, and what was done is said there and then.
            expect(q(host, 'friend-remove-21')!.closest('[inert]')).toBeNull();
            expect(document.activeElement).toBe(q(host, 'friends-notice'));

            await end();
            expect(q(host, 'friends-requests-in')).toBeNull();
        } finally {
            stop();
        }
    });

    it('eases the preview of an invitation in and out, and out of reach on its way', async () => {
        const { end, stop } = easing();
        try {
            const friendInvitation = vi.fn(async () => ({
                status: 200,
                body: { to: 'mari@example.com', subject: 'Emne', body: 'Tekst', status: 'ready' },
            }));
            const host = mountPage(FriendInvitation, { api: { friendInvitation } }, { locale: 'nb', messages: nb });
            // The region is there before the words that it says, which the press brings at once.
            const region = host.querySelector('[role="status"]')!;
            expect(region.textContent).toBe('');
            q(host, 'friends-invite')!.click();
            await nextTick();
            expect(region.isConnected).toBe(true);
            expect(region.textContent!.trim()).toBe(nb['friends_invite.checking']);
            await settle();
            expect(q(host, 'friends-invite-preview')!.textContent).toContain('Emne');
            expect(q(host, 'friends-invite-send')).not.toBeNull();

            await press(host, 'friends-invite');
            expect(q(host, 'friends-invite')!.getAttribute('aria-expanded')).toBe('false');
            expect(q(host, 'friends-invite-preview')!.hasAttribute('inert')).toBe(true);
            await end();
            expect(q(host, 'friends-invite-preview')).toBeNull();
        } finally {
            stop();
        }
    });

    it('does nothing when the question is answered no', async () => {
        const api = fakeApi();
        const host = mount(api);

        await press(host, 'friend-remove-1');
        await press(host, 'friend-confirm-no');

        expect(api.endFriendship).not.toHaveBeenCalled();
        expect(q(host, 'friend-remove-1')).not.toBeNull();
        expect(host.querySelector('main dialog')!.hasAttribute('open')).toBe(false);
    });

    it("blocks a friend by the row's username after the question, moves them to the blocked list and ends the friendship on the page", async () => {
        const api = fakeApi();
        const host = mount(api);

        await press(host, 'friend-block-1');
        expect(host.querySelector('main dialog h2')!.textContent).toBe('Blokkere OLA Eksempel (@ola)?');
        await press(host, 'friend-confirm-yes');

        expect(api.block).toHaveBeenCalledWith(expect.objectContaining({ username: 'ola' }));
        expect(q(host, 'friend-remove-1')).toBeNull();
        expect(q(host, 'friends-blocked')!.textContent).toContain('ola');
        expect(q(host, 'friends-notice')!.textContent!.trim()).toBe('ola Eksempel er blokkert.');
        expect(document.activeElement).toBe(q(host, 'friends-notice'));
    });

    it('can block a request that came, which the asker is not told of', async () => {
        const api = fakeApi();
        const host = mount(api);

        await press(host, 'friend-block-21');
        await press(host, 'friend-confirm-yes');

        expect(api.block).toHaveBeenCalledWith(expect.objectContaining({ username: 'petra' }));
        expect(q(host, 'friends-requests-in')).toBeNull();
    });

    it('says a refusal of blocking on the status line and leaves the add field alone: it is not the field that was refused', async () => {
        const api = fakeApi();
        api.block.mockResolvedValue(unavailable);
        const host = mount(api);

        await press(host, 'friend-add-toggle');
        await press(host, 'friend-block-1');
        await press(host, 'friend-confirm-yes');

        expect(q(host, 'friends-notice')!.textContent!.trim()).toBe(nb['api.error.friend_unavailable']);
        expect(q(host, 'friends-error')).toBeNull();
        expect(q(host, 'friends-add-field')!.getAttribute('aria-invalid')).toBeNull();
        expect(q(host, 'friend-remove-1')).not.toBeNull();
        expect(document.activeElement).toBe(q(host, 'friends-notice'));
    });

    it("says the limit of a row's press on the status line, in every language", async () => {
        for (const [locale, messages] of [
            ['nb', nb],
            ['nn', nn],
            ['en', en],
            ['es', es],
        ] as const) {
            const api = fakeApi();
            api.accept.mockResolvedValue({ status: 429, body: { message: 'account.error.throttled' } });
            const host = mount(api, DEFAULT, messages, locale);

            await press(host, 'friend-accept-21');

            expect(q(host, 'friends-notice')!.textContent!.trim(), locale).toBe(messages['account.error.throttled']);
            expect(q(host, 'friends-error'), locale).toBeNull();
            expect(document.activeElement, locale).toBe(q(host, 'friends-notice'));
            host.remove();
        }
    });

    it('shows a key the page has no text for as its own words, never as a bare key', async () => {
        const api = fakeApi();
        api.accept.mockResolvedValue({ status: 422, body: { message: 'api.error.something_new' } });
        const host = mount(api);

        await press(host, 'friend-accept-21');

        expect(q(host, 'friends-notice')!.textContent!.trim()).toBe(nb['friends.failed']);
    });

    it('cannot be confirmed while another request is on its way: the question stays and its yes waits', async () => {
        const api = fakeApi();
        let answer: (reply: Reply) => void = () => {};
        api.ask.mockImplementation(() => new Promise<Reply>((resolve) => (answer = resolve)));
        const host = mount(api);
        await press(host, 'friend-add-toggle');
        await press(host, 'friend-remove-1');
        expect((q(host, 'friend-confirm-yes') as HTMLButtonElement).disabled).toBe(false);

        // A request begins behind the open question (the form can be sent by script, as a test or an extension does).
        await type(host, 'nina');
        await submit(host);
        expect((q(host, 'friend-confirm-yes') as HTMLButtonElement).disabled).toBe(true);
        q(host, 'friend-confirm-yes')!.click();
        await settle();
        expect(api.endFriendship).not.toHaveBeenCalled();
        expect(host.querySelector('main dialog')!.hasAttribute('open')).toBe(true);

        answer({ status: 201, body: { friendship: wire(30, 'nina', 'pending') } });
        await settle();
        expect((q(host, 'friend-confirm-yes') as HTMLButtonElement).disabled).toBe(false);
    });
});

describe('unblocking', () => {
    it('lifts the block and moves the focus to the line that says so, since the button went with its row', async () => {
        const api = fakeApi();
        const host = mount(api);
        q(host, 'friend-unblock-3')!.focus();

        await press(host, 'friend-unblock-3');

        expect(api.unblock).toHaveBeenCalledWith(expect.objectContaining({ id: 3 }));
        expect(q(host, 'friends-blocked')).toBeNull();
        expect(q(host, 'friends-notice')!.textContent!.trim()).toBe('Blokkeringen av Bjørn Eksempel er opphevet.');
        expect(document.activeElement).toBe(q(host, 'friends-notice'));
    });

    it('says it failed when the server did not take it, and keeps the row', async () => {
        const api = fakeApi();
        api.unblock.mockResolvedValue({ status: 500 });
        const host = mount(api);

        await press(host, 'friend-unblock-3');

        expect(q(host, 'friend-unblock-3')).not.toBeNull();
        expect(q(host, 'friends-notice')!.textContent!.trim()).toBe(nb['friends.uncertain']);
    });
});

describe('the words', () => {
    it.each([
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ])("are the page's language (%s), and every button has a name", async (locale, messages) => {
        const host = mount(fakeApi(), DEFAULT, messages, locale);

        expect(host.querySelector('h1')!.textContent).toBe(messages['friends.title']);
        expect(q(host, 'friend-add-toggle')!.textContent!.trim()).toBe(messages['friends.add_friend']);
        const refresh = q(host, 'friends-refresh')!;
        expect(refresh.getAttribute('aria-label')).toBe(messages['friends.retry']);
        expect(refresh.textContent?.trim()).toBe('');
        await press(host, 'friend-add-toggle');
        expect(q(host, 'friend-add-toggle')!.textContent!.trim()).toBe(messages['friends.confirm_no']);
        expect(q(host, 'friends-add')!.textContent!.trim()).toBe(messages['friends.add']);
        expect(host.querySelectorAll('[data-testid="friends-explain"]')).toHaveLength(1);
        for (const control of host.querySelectorAll<HTMLElement>('button, input')) {
            const name =
                control.getAttribute('aria-label') ??
                control.closest('label')?.textContent ??
                (control.id ? host.querySelector(`label[for="${control.id}"]`)?.textContent : null) ??
                control.textContent;
            expect(name?.trim(), control.outerHTML).toBeTruthy();
        }
    });
});

describe('retiring a private page', () => {
    it('says why the lists are gone in a region that was there before them', async () => {
        rememberAccount(true);
        rememberAccountId(7);
        vi.stubGlobal('fetch', async () =>
            Response.json({ message: 'api.error.unauthenticated' }, { status: 401, headers: {} }),
        );
        try {
            const host = mount(fakeApi(), { ...DEFAULT, api: undefined });
            const there = [...host.querySelectorAll('[role="status"]')];
            await press(host, 'friend-accept-21');
            await vi.waitFor(() => expect(q(host, 'friends-sign-in')).not.toBeNull());

            const said = there.filter((region) => region.isConnected).map((region) => region.textContent!.trim());
            expect(said).toContain(nb['api.error.unauthenticated']);
            expect(document.activeElement).toBe(q(host, 'friends-sign-in'));
            // The page is still Friends, and says so above it.
            const heading = host.querySelector('h1')!;
            expect(heading.textContent).toBe(nb['friends.title']);
            const why = there.find((region) => region.textContent === nb['api.error.unauthenticated'])!;
            expect(heading.compareDocumentPosition(why)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        } finally {
            vi.unstubAllGlobals();
            localStorage.clear();
        }
    });

    it.each(['before mount', 'while submitting'])(
        'hides rows on a different remembered id %s, even if the generation did not change',
        async (when) => {
            localStorage.setItem('turlink-account', '1');
            localStorage.setItem('turlink-account-id', when === 'before mount' ? '8' : '7');
            try {
                const api = fakeApi();
                let complete!: (reply: Reply) => void;
                api.ask.mockImplementation(() => new Promise((resolve) => (complete = resolve)));
                const host = mount(api);
                if (when === 'while submitting') {
                    await press(host, 'friend-add-toggle');
                    await type(host, 'nina');
                    await submit(host);
                    localStorage.setItem('turlink-account-id', '8');
                    window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-account-id' }));
                    complete({ status: 201, body: { friendship: wire(33, 'nina') } });
                }
                await settle();
                expect(q(host, 'friends-list')).toBeNull();
                expect(host.textContent).not.toContain('PETRA');
                expect(q(host, 'friends-add-field')).toBeNull();
            } finally {
                localStorage.clear();
            }
        },
    );
});

it.each([true, false])(
    'honours a delayed deletion after a concurrent plain expiry and retries a busy device, remembered = %s',
    async (remembered) => {
        rememberAccount(true);
        if (remembered) rememberAccountId(7);
        const store = device.memoryStore();
        const remove = vi.spyOn(store, 'removeOwner').mockRejectedValueOnce(new Error('busy'));
        const open = vi.spyOn(device, 'idbStore').mockResolvedValue(store);
        let complete!: (response: Response) => void;
        vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => (complete = resolve)));
        try {
            const host = mount(fakeApi(), { ...DEFAULT, api: undefined });
            await press(host, 'friend-accept-21');
            rememberAccount(false, 'expired');
            window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-account' }));
            complete(Response.json({ message: 'api.error.account_deleted' }, { status: 401 }));
            await vi.waitFor(() => expect(q(host, 'friends-cleanup-retry')).not.toBeNull());
            expect(q(host, 'friends-list')).toBeNull();
            expect(host.textContent).not.toContain('PETRA');
            await press(host, 'friends-cleanup-retry');
            await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
            expect(remove.mock.calls).toEqual([[accountOwner(7)], [accountOwner(7)]]);
            expect(q(host, 'friends-cleanup-retry')).toBeNull();
        } finally {
            open.mockRestore();
            vi.unstubAllGlobals();
            localStorage.clear();
        }
    },
);

it('keeps focus in a new draft while the previously pressed row disappears', async () => {
    const api = fakeApi();
    let release!: (reply: Reply) => void;
    api.accept.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    const host = mount(api);
    await press(host, 'friend-add-toggle');
    await press(host, 'friend-accept-21');
    const field = q(host, 'friends-add-field')!;
    field.focus();
    await type(host, 'next_name');
    release({ status: 200, body: { friendship: wire(21, 'petra') } });
    await settle();
    expect(document.activeElement).toBe(field);
    expect(q(host, 'friend-remove-21')).not.toBeNull();
});

it('delivers a delayed deleted-account notice even after moving to another Inertia page', async () => {
    rememberAccount(true);
    rememberAccountId(7);
    const store = device.memoryStore();
    const remove = vi.spyOn(store, 'removeOwner');
    const open = vi.spyOn(device, 'idbStore').mockResolvedValue(store);
    let release!: (response: Response) => void;
    vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => (release = resolve)));
    try {
        const host = mount(fakeApi(), { ...DEFAULT, api: undefined });
        await press(host, 'friend-accept-21');
        unmountPages();
        release(Response.json({ message: 'api.error.account_deleted' }, { status: 401 }));
        await vi.waitFor(() => expect(remove).toHaveBeenCalledExactlyOnceWith(accountOwner(7)));
    } finally {
        open.mockRestore();
        vi.unstubAllGlobals();
        localStorage.clear();
    }
});

// The socket can discover its channel on either side of the pending response.
function mismatchedViewer(rediscover: () => Promise<Response>) {
    vi.stubGlobal('fetch', async (url: string) => {
        if (url === '/account/updates') return new Response(null, { status: 204 });
        if (url === '/account/me') return rediscover();
        return Response.json({}, { status: 412, headers: { 'X-Account-Mismatch': '1' } });
    });
}

it('forgets only the superseded viewer and delivers a rediscovery deletion after navigation', async () => {
    rememberAccount(true);
    rememberAccountId(7);
    const store = device.memoryStore();
    const remove = vi.spyOn(store, 'removeOwner');
    const open = vi.spyOn(device, 'idbStore').mockResolvedValue(store);
    let release!: (response: Response) => void;
    mismatchedViewer(() => new Promise<Response>((resolve) => (release = resolve)));
    try {
        const host = mount(fakeApi(), { ...DEFAULT, api: undefined });
        await press(host, 'friend-accept-21');
        await vi.waitFor(() => expect(q(host, 'friends-rediscover')).not.toBeNull());
        expect(localStorage.getItem('turlink-account-id')).toBeNull();
        rememberAccountId(8);
        await press(host, 'friends-rediscover');
        unmountPages();
        rememberAccount(false, 'expired');
        release(Response.json({ message: 'api.error.account_deleted' }, { status: 401 }));
        await vi.waitFor(() => expect(remove).toHaveBeenCalledExactlyOnceWith(accountOwner(8)));
    } finally {
        open.mockRestore();
        vi.unstubAllGlobals();
        localStorage.clear();
    }
});

it('announces a delayed denial separately while the next username is being drafted', async () => {
    const api = fakeApi();
    let answer!: (reply: Reply) => void;
    api.ask.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const host = mount(api);
    await press(host, 'friend-add-toggle');
    await type(host, 'previous');
    await submit(host);
    await type(host, 'next_name');
    answer(unavailable);
    await settle();
    expect(q(host, 'friends-add-field')!.getAttribute('aria-invalid')).toBeNull();
    expect(q(host, 'friends-error')).toBeNull();
    expect(q(host, 'friends-notice')?.textContent).toContain(nb['api.error.friend_unavailable']);
});

it.each([true, false])(
    'keeps the pending Ask result across a restored standalone page, accepted = %s',
    async (accepted) => {
        const api = fakeApi();
        let release!: (reply: Reply) => void;
        api.ask.mockImplementation(() => new Promise((resolve) => (release = resolve)));
        const check = vi.fn(async () =>
            Response.json({ user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } }),
        );
        vi.stubGlobal('fetch', check);
        try {
            const host = mount(api);
            await press(host, 'friend-add-toggle');
            await type(host, 'nina');
            await submit(host);
            window.dispatchEvent(new Event('pagehide'));
            await settle();
            expect(q(host, 'friends-add-field')).toBeNull();
            window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
            await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
            release(accepted ? { status: 201, body: { friendship: wire(30, 'nina', 'pending') } } : unavailable);
            await vi.waitFor(() => expect(q(host, 'friend-add-toggle')).not.toBeNull());
            expect(document.activeElement).not.toBe(q(host, 'friend-add-toggle'));
            expect(api.friends).toHaveBeenCalledOnce();
            expect(api.blocks).toHaveBeenCalledOnce();
            expect(api.ask).toHaveBeenCalledOnce();
            if (accepted) {
                expect(q(host, 'friends-add-field')).toBeNull();
                expect(q(host, 'friends-notice')?.textContent?.trim()).toBe(
                    'Forespørselen til NINA Eksempel er sendt.',
                );
            } else {
                expect(q(host, 'friends-add-field')).not.toBeNull();
                expect(document.activeElement).not.toBe(q(host, 'friends-add-field'));
                expect(q(host, 'friends-error')?.textContent?.trim()).toBe(nb['api.error.friend_unavailable']);
            }
        } finally {
            vi.unstubAllGlobals();
        }
    },
);

it('keeps the throttling text when rediscovering a changed session', async () => {
    mismatchedViewer(async () => Response.json({ message: 'account.error.throttled' }, { status: 429 }));
    try {
        const host = mount(fakeApi(), { ...DEFAULT, api: undefined });
        await press(host, 'friend-accept-21');
        await vi.waitFor(() => expect(q(host, 'friends-rediscover')).not.toBeNull());
        await press(host, 'friends-rediscover');
        await vi.waitFor(() => expect(host.textContent).toContain(nb['account.error.throttled']));
        expect(q(host, 'friends-add-field')).toBeNull();
    } finally {
        vi.unstubAllGlobals();
    }
});

it.each(['identity', 'lists'])(
    'shows throttling during %s recovery without moving focus from the header',
    async (step) => {
        const api = fakeApi();
        const body = { message: 'account.error.throttled' };
        if (step === 'lists') api.blocks.mockResolvedValueOnce({ status: 429, body });
        let release!: (reply: Response) => void;
        vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => (release = resolve)));
        try {
            const host = mount(api);
            window.dispatchEvent(new Event('pagehide'));
            window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
            await vi.waitFor(() => expect(release).toBeDefined());
            const header = host.querySelector<HTMLElement>('header button')!;
            header.focus();
            expect(document.activeElement).toBe(header);
            release(
                step === 'identity'
                    ? Response.json(body, { status: 429 })
                    : Response.json({ user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } }),
            );
            await vi.waitFor(() => expect(q(host, 'friends-rediscover')).not.toBeNull());
            expect.soft(host.textContent).toContain(nb['account.error.throttled']);
            expect(document.activeElement).toBe(header);
        } finally {
            vi.unstubAllGlobals();
        }
    },
);

it.each(['identity', 'lists'])(
    'a transient %s failure on restore keeps the draft and pending result for same-viewer retry',
    async (failure) => {
        const api = fakeApi();
        let answer!: (reply: Reply) => void;
        api.ask.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
        const me = vi.fn(async () =>
            Response.json({ user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } }),
        );
        if (failure === 'identity') me.mockResolvedValueOnce(new Response(null, { status: 503 }));
        else api.blocks.mockResolvedValueOnce({ status: 503 });
        vi.stubGlobal('fetch', me);
        try {
            const host = mount(api);
            await press(host, 'friend-add-toggle');
            await type(host, 'nina');
            await submit(host);
            await type(host, 'private_draft');
            window.dispatchEvent(new Event('pagehide'));
            answer({ status: 201, body: { friendship: wire(30, 'nina', 'pending') } });
            await settle();
            window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
            await vi.waitFor(() => expect(q(host, 'friends-rediscover')).not.toBeNull());
            expect(q(host, 'friends-add-field')).toBeNull();
            expect(host.textContent).not.toContain('NINA');
            await press(host, 'friends-rediscover');
            await vi.waitFor(() => expect(q(host, 'friends-add-field')).not.toBeNull());
            expect(document.activeElement).toBe(q(host, 'friends-add-field'));
            expect((q(host, 'friends-add-field') as HTMLInputElement).value).toBe('private_draft');
            expect(q(host, 'friends-notice')?.textContent).toContain('NINA Eksempel');
            expect(api.ask).toHaveBeenCalledOnce();
        } finally {
            vi.unstubAllGlobals();
        }
    },
);

it('restores standalone lists and draft on history verification after a manual read failed', async () => {
    const api = fakeApi();
    api.friends
        .mockResolvedValueOnce({ status: 503 })
        .mockResolvedValue({ status: 200, body: { friendships: [wire(42, 'anna')] } });
    vi.stubGlobal('fetch', async () =>
        Response.json({ user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } }),
    );
    try {
        const host = mount(api);
        await press(host, 'friend-add-toggle');
        await type(host, 'private_draft');
        await press(host, 'friends-refresh');
        expect(q(host, 'friends-retry')).not.toBeNull();
        window.dispatchEvent(new Event('pagehide'));
        window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
        await vi.waitFor(() => expect(q(host, 'friend-remove-42')).not.toBeNull());
        expect((q(host, 'friends-add-field') as HTMLInputElement).value).toBe('private_draft');
    } finally {
        vi.unstubAllGlobals();
    }
});

it('keeps the sharing choices readable with an earlier catalogue and no friends yet', async () => {
    const { default: LiveWalks } = await import('../../resources/js/components/LiveWalks.vue');
    const messages: Record<string, string> = { ...en };
    for (const suffix of ['choose', 'edit', 'start', 'waiting', 'no_friends'])
        delete messages['friends.live_' + suffix];
    const owner = reactive({ active: false, version: 'a', audience: [] });
    const live = reactive({
        state: { owner, walks: [] },
        waitingForUpload: true,
        eligible: (): boolean => !live.waitingForUpload,
    });
    const friendships = reactive<{ id: number; name: string; username: string; state: string }[]>([]);
    const host = mountPage(
        LiveWalks,
        { live, recording: true, disabled: false, friendships },
        { locale: 'en', messages },
    );
    await vi.waitFor(() => expect(host.textContent).toContain(en['friends.live_unavailable']));
    live.waitingForUpload = false;
    await settle();
    expect(host.textContent).toContain(en['friends.empty']);
    friendships.push({ id: 1, name: 'A', username: 'a', state: 'accepted' });
    await settle();
    expect(host.textContent).toContain(en['friends.live_confirm']);
    expect(host.textContent).not.toContain('friends.live_');
    owner.active = true;
    await settle();
    expect(host.textContent).not.toContain('friends.live_');
});

it('says that the friends on the map are disconnected only while they are', async () => {
    const { default: LiveWalks } = await import('../../resources/js/components/LiveWalks.vue');
    // A public site has no socket, so `connected` is never true there.
    const state = reactive({
        owner: null,
        walks: [{ source: 's' }],
        connected: false,
        polled: true,
        disconnected: false,
    });
    const live = { state, eligible: () => true, canShow: () => true };
    const host = mountPage(
        LiveWalks,
        { live, recording: false, disabled: false, friendships: [] },
        { locale: 'en', messages: en },
    );
    expect(host.textContent).not.toContain(en['map.live.disconnected']);
    state.disconnected = true;
    await settle();
    expect(host.textContent).toContain(en['map.live.disconnected']);
    state.walks = [];
    await settle();
    expect(host.textContent).not.toContain(en['map.live.disconnected']);
});

it('says each thing the walk waits for in one region that is there from the start', async () => {
    const { default: LiveWalks } = await import('../../resources/js/components/LiveWalks.vue');
    const state = reactive({
        owner: null as null | { active: boolean; version: string; audience: [] },
        walks: [],
        sharing: false,
        stopping: false,
        offline: false,
    });
    const live = reactive({
        state,
        checkingOwner: true,
        waitingForUpload: false,
        eligible: () => state.owner !== null,
    });
    const host = mountPage(
        LiveWalks,
        { live, recording: true, disabled: false, friendships: [] },
        { locale: 'en', messages: en },
    );
    const region = host.querySelector('.live-audience > [role="status"]')!;
    const says = async (change: () => void) => {
        change();
        await settle();
        expect(host.querySelector('.live-audience > [role="status"]')).toBe(region);
        return region.textContent;
    };
    expect(await says(() => {})).toBe(en['friends.live_checking']);
    // An answer that was dropped leaves no check for a moment, until the next one. That is not said as an answer.
    expect(await says(() => (live.checkingOwner = false))).toBe(en['friends.live_checking']);
    expect(await says(() => (live.checkingOwner = true))).toBe(en['friends.live_checking']);
    live.checkingOwner = false;
    await vi.waitFor(() => expect(region.textContent).toBe(en['friends.live_unavailable']));
    expect(await says(() => (state.sharing = true))).toBe(en['map.live.unverified']);
    expect(await says(() => (state.offline = true))).toBe(en['friends.offline']);
    expect(await says(() => (state.stopping = true))).toBe(en['map.live.stopping']);
    const ready = () => {
        Object.assign(state, { sharing: false, offline: false, stopping: false });
        state.owner = { active: false, version: 'a', audience: [] };
    };
    expect(await says(ready)).toBe('');
});

it('keeps the focus in the section when sharing starts, is refused or has stopped', async () => {
    const { default: LiveWalks } = await import('../../resources/js/components/LiveWalks.vue');
    const state = reactive({
        owner: { active: false, version: 'a', audience: [] as { id: number; state: string }[] },
        walks: [],
        sharing: false,
        working: false,
    });
    let answer!: (reply: { status: number }) => void;
    const share = vi.fn(() => new Promise<{ status: number }>((done) => (answer = done)));
    const stop = vi.fn(async () => {
        state.sharing = false;
        Object.assign(state.owner, { active: false, version: 'c', audience: [] });
    });
    const props = reactive({
        live: { state, eligible: () => true, share, stop },
        recording: true,
        disabled: false,
        friendships: [{ id: 1, name: 'A', username: 'a', state: 'accepted' }],
    });
    const host = mountPage(
        defineComponent({ setup: () => () => h(LiveWalks as never, { ...props }) }),
        {},
        { locale: 'en', messages: en },
    );
    const heading = () => host.querySelector('.live-audience h2');
    const group = q(host, 'live-recipient-1')!.closest('fieldset')!;
    expect(group.querySelector('legend')!.textContent!.trim()).toBe(en['friends.live_choose']);
    const confirm = async (status: number, change = () => {}) => {
        const button = q(host, 'live-confirm') as HTMLButtonElement;
        button.focus();
        button.click();
        props.disabled = true;
        await settle();
        change();
        answer({ status });
        props.disabled = false;
        await settle();
    };
    await press(host, 'live-recipient-1');
    await confirm(503);
    expect(document.activeElement).toBe(q(host, 'live-confirm'));
    // Shared: the choices fold together and the button goes with them.
    await confirm(200, () => {
        state.sharing = true;
        Object.assign(state.owner, { active: true, version: 'b', audience: [{ id: 1, state: 'accepted' }] });
    });
    const button = host.querySelector<HTMLButtonElement>('.live-audience > .danger')!;
    button.focus();
    button.click();
    await settle();
    expect(stop).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(heading());
});

it('offers one named recipient once and keeps sharing off until confirmation', async () => {
    const { default: LiveWalks } = await import('../../resources/js/components/LiveWalks.vue');
    const owner = reactive({ active: false, version: 'a', audience: [] as { id: number; state: string }[] });
    const share = vi.fn(async () => ({ status: 200 }));
    const live = { state: { owner, walks: [] }, eligible: () => true, share };
    const host = mountPage(
        LiveWalks,
        {
            live,
            recording: true,
            disabled: false,
            friendships: [{ id: 1, name: 'A', username: 'a', state: 'accepted' }],
        },
        { locale: 'en', messages: en },
    );
    expect(q(host, 'live-all')).toBeNull();
    expect(host.textContent).not.toContain(en['friends.live_replace']);
    expect(host.textContent).toContain(en['friends.live_consent']);
    expect((q(host, 'live-confirm') as HTMLButtonElement).disabled).toBe(true);
    await press(host, 'live-recipient-1');
    expect(share).not.toHaveBeenCalled();
    await press(host, 'live-confirm');
    expect(share).toHaveBeenCalledWith(owner, { mode: 'selected', friends: [1] }, expect.any(Function));
    Object.assign(owner, { active: true, version: 'b', audience: [{ id: 1, state: 'accepted' }] });
    await settle();
    expect(host.querySelector('details')?.open).toBe(false);
    expect(host.querySelector('h2')?.textContent).toContain(en['map.live.sharing']);
    expect(host.textContent).toContain(en['friends.live_replace']);
});

it('never confirms an invisible recipient and locks all friends to the visible accepted IDs', async () => {
    const { default: LiveWalks } = await import('../../resources/js/components/LiveWalks.vue');
    const share = vi.fn(async () => ({ status: 200 }));
    const owner = { active: true, version: 'a', audience: [{ id: 2, state: 'accepted' }] };
    const live = { state: { owner, walks: [] }, eligible: () => true, share };
    const host = mountPage(
        LiveWalks,
        {
            live,
            recording: true,
            disabled: false,
            friendships: [
                { id: 1, name: 'A', username: 'a', state: 'accepted' },
                { id: 3, name: 'B', username: 'b', state: 'accepted' },
            ],
        },
        { locale: 'en', messages: en },
    );
    await press(host, 'live-confirm');
    expect(share).not.toHaveBeenCalled();
    await press(host, 'live-all');
    await press(host, 'live-confirm');
    expect(share).toHaveBeenCalledWith(owner, { mode: 'all', friends: [1, 3] }, expect.any(Function));
});

it.each(['accept', 'ask'] as const)(
    'a held %s cannot initiate a fit after hiding and restoring the document',
    async (action) => {
        const { default: FriendsView } = await import('../../resources/js/components/FriendsView.vue');
        const api = fakeApi();
        api.friends.mockResolvedValue({ status: 200, body: { friendships: DEFAULT.friendships } });
        let reply!: (response: Reply) => void;
        api[action].mockImplementationOnce(() => new Promise((done) => (reply = done)));
        const live = {
            state: {},
            panel: vi.fn(),
            eligible: () => false,
            relationships: vi.fn(),
            allowed: () => true,
            refresh: vi.fn(),
            captureCamera: () => () => true,
            snapshot: vi.fn(),
            show: vi.fn(async () => true),
        };
        const me = { user: { id: 7 }, badges: { friend_requests: 1, shared_trips: 0 } };
        const ctl = { state: { account: { kind: 'account', me }, live, recorder: { phase: 'idle' } } };
        rememberAccount(true);
        rememberAccountId(7);
        vi.stubGlobal('fetch', async () => Response.json(me));
        try {
            const host = mountPage(FriendsView, { api, viewerId: 7, open: true, ctl });
            await vi.waitFor(() => expect(q(host, 'friend-accept-21')).not.toBeNull());
            expect(q(host, 'friends-explain')!.textContent).toContain(nb['friends.explain']);
            if (action === 'accept') await press(host, 'friend-accept-21');
            else {
                await press(host, 'friend-add-toggle');
                await type(host, 'petra');
                await submit(host);
            }
            expect(api[action]).toHaveBeenCalledOnce();
            Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
            document.dispatchEvent(new Event('visibilitychange'));
            Reflect.deleteProperty(document, 'visibilityState');
            document.dispatchEvent(new Event('visibilitychange'));
            reply({
                status: action === 'ask' ? 201 : 200,
                body: {
                    friendship: wire(21, 'petra'),
                    live_offer: {
                        friendship_id: 21,
                        epoch: 1,
                        source: '11111111-1111-1111-1111-111111111111',
                        uuid: '22222222-2222-2222-2222-222222222222',
                    },
                },
            });
            await vi.waitFor(() => expect(q(host, 'friend-more-21')).not.toBeNull());
            expect(live.show).not.toHaveBeenCalled();
        } finally {
            Reflect.deleteProperty(document, 'visibilityState');
            rememberAccount(false);
            vi.unstubAllGlobals();
        }
    },
);
it('keeps the map shortcut in place during a slow check without retaining access to a concealed fix', async () => {
    const { default: FriendWalk } = await import('../../resources/js/components/FriendWalk.vue');
    const position = { lat: 60, lon: 10, t: Date.now() };
    const walk = {
        source: 's',
        friendship_id: 1,
        position,
        server_ms: position.t,
        start: { wall: position.t, mono: performance.now() },
    };
    const state = reactive({ now: position.t, rechecking: false, failed: false });
    const live = { state, positions: reactive(new Map([[1, 's']])), canShow: () => true, drive: vi.fn() };
    const onShow = vi.fn();
    const friend = { id: 1, state: 'accepted', direction: 'incoming', name: 'A', username: 'a' };
    const host = mountPage(FriendWalk, { live, walk, friend, disabled: false, onShow });
    const show = q(host, 'friend-show-1')!;
    expect(show.getAttribute('aria-label')).toContain('A @a');
    show.focus();
    state.rechecking = true;
    live.positions.clear();
    await settle();
    expect(q(host, 'friend-online-1')).toBeNull();
    expect(q(host, 'friend-profile-1')).toBeNull();
    expect(q(host, 'friend-show-1')).toBe(show);
    expect(show.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(show);
    show.click();
    await press(host, 'live-drive');
    expect(onShow).not.toHaveBeenCalled();
    expect(live.drive).not.toHaveBeenCalled();
    live.positions.set(1, 's');
    state.rechecking = false;
    await settle();
    expect(q(host, 'friend-show-1')).toBe(show);
    expect(show.getAttribute('aria-disabled')).toBe('false');
    show.click();
    expect(onShow).toHaveBeenCalledWith('s');
});
it.each(['pagination', 'pending'])('pauses hidden activity %s and resumes once when visible', async (stage) => {
    const { default: RecentActivity } = await import('../../resources/js/components/RecentActivity.vue');
    const props = reactive({ version: 1 });
    const page = (before?: number): Reply => ({
        status: 200,
        body: {
            items: [{ id: before ?? 2, read: true, name: 'Mari', username: 'mari', kind: 'request' }],
            next: before ? undefined : 1,
        },
    });
    const activity = vi.fn(async (before?: number) => page(before));
    const api = { activity, readActivity: vi.fn() };
    // Like mountPage, render the virtual-DOM component behind the shared Vapor declaration.
    const host = mountPage({ render: () => h(RecentActivity as never, { ...props, api }) });
    await settle();
    host.querySelector('button')!.click();
    await settle();
    expect(activity).toHaveBeenCalledTimes(2);
    let release!: (reply: Reply) => void;
    activity.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    props.version++;
    await settle();
    if (stage === 'pending') props.version++;
    await settle();
    try {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        release(page());
        await settle();
        expect(activity).toHaveBeenCalledTimes(3);
    } finally {
        Reflect.deleteProperty(document, 'visibilityState');
        document.dispatchEvent(new Event('visibilitychange'));
    }
    await settle();
    expect(activity.mock.calls.slice(3).map(([cursor]) => cursor)).toEqual([undefined, 1]);
});

it('restores visible focus when the final activity retry disappears', async () => {
    const { default: RecentActivity } = await import('../../resources/js/components/RecentActivity.vue');
    const activity = vi
        .fn(async (): Promise<Reply> => ({ status: 200, body: { items: [] } }))
        .mockResolvedValueOnce({ status: 503 });
    const onEmptyFocus = vi.fn();
    const host = mountPage(RecentActivity, { api: { activity }, version: 1, onEmptyFocus });
    await settle();
    // With nothing read yet the message comes with its section, where a status would not be heard.
    expect(host.querySelector('[role="alert"]')!.textContent!.trim()).toBe(nb['friends.activity_failed']);
    const retry = host.querySelector('button')!;
    retry.focus();
    retry.click();
    await settle();
    expect(onEmptyFocus).toHaveBeenCalledOnce();
});

it.each(['the same viewer', 'another viewer'])(
    'keeps a write that ends while the page is hidden and reads the lists only for %s',
    async (viewer) => {
        rememberAccount(true);
        rememberAccountId(7);
        const api = fakeApi();
        let answer!: (reply: Reply) => void;
        api.ask.mockImplementation(() => new Promise<Reply>((resolve) => (answer = resolve)));
        const host = mount(api);
        await settle();
        const reads = api.friends.mock.calls.length;
        const see = (state: 'hidden' | 'visible') => {
            Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
            document.dispatchEvent(new Event('visibilitychange'));
        };
        try {
            await press(host, 'friend-add-toggle');
            await type(host, 'nina');
            await submit(host);
            see('hidden');
            // A lost reply is read back from the lists, which a hidden page leaves alone.
            answer({ status: 500 });
            await settle();
            expect(api.friends).toHaveBeenCalledTimes(reads);

            if (viewer === 'another viewer') rememberAccountId(8);
            see('visible');
            await settle();

            const same = viewer === 'the same viewer';
            expect(api.friends).toHaveBeenCalledTimes(reads + (same ? 1 : 0));
            expect(host.textContent!.includes(nb['friends.uncertain'])).toBe(same);
        } finally {
            Reflect.deleteProperty(document, 'visibilityState');
            rememberAccountId(null);
            rememberAccount(false);
        }
    },
);

it('refreshes the standalone request list from a private hint without reading the activity feed', async () => {
    const updates = await import('../../resources/js/record/updates');
    const listen = vi.spyOn(updates, 'listen').mockReturnValue(() => {});
    const rows = [wire(31, 'petra', 'pending', 'incoming')];
    const reads: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
        reads.push(url);
        if (url === '/account/friends') return Response.json({ friendships: rows });
        if (url === '/account/blocks') return Response.json({ blocks: [] });
        return Response.json({ items: [] });
    });
    try {
        const host = mount(fakeApi(), { api: undefined, friendships: [], blocks: [] });
        await vi.waitFor(() => expect(listen).toHaveBeenCalledOnce());
        const [, current, refresh, options] = listen.mock.calls[0]!;
        expect(q(host, 'friends-requests-in')).toBeNull();
        await refresh(current);
        await settle();
        expect(q(host, 'friends-requests-in')?.textContent).toContain('@petra');
        expect(q(host, 'friend-accept-31')).not.toBeNull();
        expect(reads.sort()).toEqual(['/account/blocks', '/account/friends']);
        expect(options?.cost?.()).toBe(2);
        expect(q(host, 'activity-announcement')).toBeNull();
        expect(q(host, 'friend-request-announcement')?.textContent).toContain('@petra');
        rows.length = 0;
        await refresh(current);
        await settle();
        expect(q(host, 'friends-requests-in')).toBeNull();
        expect(q(host, 'friend-request-announcement')?.textContent).toBe('');
    } finally {
        listen.mockRestore();
        vi.unstubAllGlobals();
    }
});

describe('announcing activity', () => {
    const item = (id: number, name: string) => ({
        id,
        name,
        username: name.toLowerCase(),
        kind: 'request',
        read: false,
    });
    const said = (name: string) => nb['friends.activity_request'].replace('{name}', `${name} (@${name.toLowerCase()})`);
    const batch = (count: number, name: string) =>
        nb['friends.activity_new'].replace('{count}', String(count)).replace('{message}', said(name));

    /** The map panel over the real client, with the server's activity held in `server`. */
    async function withActivity(messages: Record<string, string> = nb, items: unknown[] = [], next?: number) {
        const { default: FriendsView } = await import('../../resources/js/components/FriendsView.vue');
        const me = { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } };
        const ctl = { state: { account: { kind: 'account', me }, recorder: { phase: 'idle' } } };
        rememberAccount(true);
        rememberAccountId(7);
        const server = { items, next: next ?? null, reads: 0 };
        vi.stubGlobal('fetch', async (url: string) => {
            if (url.startsWith('/account/activity')) {
                server.reads++;
                return Response.json({ items: server.items, next: server.next });
            }
            if (url === '/account/friends') return Response.json({ friendships: [] });
            if (url === '/account/blocks') return Response.json({ blocks: [] });
            return Response.json(me);
        });
        const host = mountPage(FriendsView, { viewerId: 7, open: true, ctl }, { messages });
        await vi.waitFor(() => expect(server.reads).toBeGreaterThan(0));
        await settle();
        const region = () => q(host, 'activity-announcement')!;
        /** One refresh of the page, with the list the server has by then. */
        async function arrive(items: unknown[], next: number | null = null) {
            Object.assign(server, { items, next });
            const before = server.reads;
            await press(host, 'friends-refresh');
            await vi.waitFor(() => expect(server.reads).toBeGreaterThan(before));
            await settle();
        }
        return { host, region, arrive };
    }
    afterEach(() => {
        rememberAccount(false);
        vi.unstubAllGlobals();
    });

    it('announces an activity that committed late, with a lower number than one already announced', async () => {
        const { region, arrive } = await withActivity();
        await arrive([item(5, 'Mari')]);
        expect(region().textContent).toBe(said('Mari'));

        await arrive([item(5, 'Mari'), item(4, 'Ola')]);

        expect(region().textContent).toBe(said('Ola'));
    });

    it('says how many arrived together, and says it again for a next one with the same words', async () => {
        const { region, arrive } = await withActivity();
        await arrive([item(5, 'Mari')]);

        const rows = [item(7, 'Per'), item(6, 'Kari'), item(5, 'Mari')];
        await arrive(rows);
        expect(region().textContent).toBe(batch(2, 'Per'));
        // A repeated read of the same list changes nothing.
        const counted = region().firstElementChild;
        await arrive(rows);
        expect(region().firstElementChild).toBe(counted);
        expect(region().textContent).toBe(batch(2, 'Per'));

        await arrive([item(8, 'Ada'), ...rows]);
        const first = region().firstElementChild;
        expect(region().textContent).toBe(said('Ada'));
        await arrive([item(9, 'Ada'), item(8, 'Ada'), ...rows]);
        // The same words for another event: only a new node is read out again.
        expect(region().textContent).toBe(said('Ada'));
        expect(region().firstElementChild).not.toBe(first);
    });

    it('does not announce an older activity that a removal brings onto the page', async () => {
        const read = (id: number, name: string) => ({ ...item(id, name), read: true });
        // A full first page: what lies below its lowest number is history the viewer never had listed.
        const { region, arrive } = await withActivity(nb, [read(30, 'Mari'), read(20, 'Ola')], 20);

        await arrive([read(20, 'Ola'), item(12, 'Gammel')], 12);
        expect(region().textContent).toBe('');
        // Above it, a row never listed is an arrival, although a higher number was listed before.
        await arrive([item(25, 'Sen'), read(20, 'Ola')], 12);
        expect(region().textContent).toBe(said('Sen'));
    });

    it('does not announce what a full page left out when a removal brings it on', async () => {
        // The first read found nothing; then more arrived together than a page holds.
        const { region, arrive } = await withActivity();
        await arrive([item(30, 'Mari'), item(20, 'Ola')], 20);
        await arrive([item(20, 'Ola'), item(12, 'Gammel')], 12);

        expect(region().textContent).toBe('');
    });

    it('keeps the page, and names the newest alone, with the catalogue of an older server', async () => {
        const messages: Record<string, string> = { ...nb };
        delete messages['friends.activity_new'];
        const { region, arrive } = await withActivity(messages);

        await arrive([item(7, 'Per'), item(6, 'Kari')]);

        expect(region().textContent).toBe(said('Per'));
    });
});

it('invalidates an edited recipient set when a passive acceptance changes the audience', async () => {
    const { default: LiveWalks } = await import('../../resources/js/components/LiveWalks.vue');
    const share = vi.fn(async () => ({ status: 200 }));
    const state = reactive({
        owner: { active: true, version: 'a', audience: [{ id: 1, state: 'accepted' }] },
        walks: [],
    });
    const live = { state, eligible: () => true, share };
    const friendships = reactive(
        [1, 2].map((id) => ({ id, name: 'Person ' + id, username: 'person' + id, state: 'accepted' })),
    );
    const host = mountPage(
        LiveWalks,
        { live, recording: true, disabled: false, friendships },
        { locale: 'en', messages: en },
    );
    const choices = host.querySelectorAll<HTMLInputElement>(
        '[data-testid="live-all"], [data-testid^="live-recipient-"]',
    );
    choices[1]!.click();
    choices[2]!.click();
    await settle();
    friendships.push({ id: 3, name: 'Person 3', username: 'person3', state: 'accepted' });
    await pressAfterChange();
    async function pressAfterChange() {
        await settle();
        await press(host, 'live-confirm');
        expect(share).not.toHaveBeenCalled();
        expect((q(host, 'live-confirm') as HTMLButtonElement).disabled).toBe(true);
    }
    state.owner.version = 'b';
    await pressAfterChange();
});

it('binds the checked offer to the exact name, walk and all retained recipients', async () => {
    const { default: FriendsView } = await import('../../resources/js/components/FriendsView.vue');
    const api = fakeApi();
    api.friends.mockResolvedValue({ status: 200, body: { friendships: DEFAULT.friendships } });
    const owner = reactive({
        version: 'a',
        generation: 'first',
        active: true,
        audience: [{ id: 1, state: 'accepted' }],
    });
    const live = {
        state: { owner, walks: [] },
        eligible: () => true,
        panel: vi.fn(),
        relationships: vi.fn(),
        inspect: vi.fn(),
    };
    const me = { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } };
    const trip = reactive({ uuid: 'one' });
    const ctl = { state: { account: { kind: 'account', me }, live, recorder: { phase: 'recording', trip } } };
    rememberAccount(true);
    rememberAccountId(7);
    vi.stubGlobal('fetch', async () => Response.json(me));
    try {
        const partial = mountPage(FriendsView, { api, viewerId: 7, open: true, ctl });
        await vi.waitFor(() => expect(q(partial, 'friend-more-1')).not.toBeNull());
        expect(q(partial, 'live-offer')).toBeNull();
        const liveView = await import('../../resources/js/components/LiveWalks.vue');
        const host = mountPage(FriendsView, { api, viewerId: 7, open: true, ctl, liveView });
        await vi.waitFor(() => expect(q(host, 'live-audience')).not.toBeNull());
        await press(host, 'friend-add-toggle');
        // A recording can be shared with someone else. Firefox must not mistake this field for the viewer’s login.
        const peer = q(host, 'friends-add-field') as HTMLInputElement;
        expectNoAutofill(peer);
        expect(peer.name).toBe('peer');
        expect(peer.form?.getAttribute('autocomplete')).toBe('off');
        const field = () => q(host, 'live-offer') as HTMLInputElement;
        await vi.waitFor(() => expect(field()?.disabled).toBe(false));
        await type(host, 'nina');
        await press(host, 'live-offer');
        await type(host, '  NINA ');
        expect(field().checked).toBe(true);
        await type(host, 'petra');
        expect(field().checked).toBe(false);
        for (const change of [
            () => (trip.uuid = 'two'),
            () => (owner.generation = 'next'),
            () => (owner.version = 'b'),
            () => owner.audience.push({ id: 30, state: 'pending' }),
        ]) {
            await press(host, 'live-offer');
            expect(field().checked).toBe(true);
            change();
            await settle();
            expect(field().checked).toBe(false);
        }
        expect(field().disabled).toBe(true);
    } finally {
        rememberAccount(false);
        vi.unstubAllGlobals();
    }
});

it('opens a route author draft and focuses it only after verifying the viewer', async () => {
    const { default: FriendsView } = await import('../../resources/js/components/FriendsView.vue');
    const api = fakeApi();
    let release!: (reply: Reply) => void;
    api.friends.mockImplementationOnce(() => new Promise((done) => (release = done)));
    const me = { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } };
    const ctl = { state: { account: { kind: 'account', me }, recorder: { phase: 'idle' } } };
    rememberAccount(true);
    rememberAccountId(7);
    vi.stubGlobal('fetch', async () => Response.json(me));
    try {
        const host = mountPage(FriendsView, { api, viewerId: 7, open: true, friendDraft: 'nina', ctl });
        await vi.waitFor(() => expect(api.friends).toHaveBeenCalledOnce());
        expect(q(host, 'friend-add-toggle')?.getAttribute('aria-expanded')).toBe('true');
        const field = q(host, 'friends-add-field') as HTMLInputElement;
        expect(field.value).toBe('');
        expect(field.readOnly).toBe(true);
        expect(document.activeElement).not.toBe(field);
        release({ status: 200, body: { friendships: [] } });
        await vi.waitFor(() => expect(document.activeElement).toBe(field));
        expect(field.value).toBe('nina');
        expect(field.readOnly).toBe(false);
        expect(api.ask).not.toHaveBeenCalled();
        await submit(host);
        await vi.waitFor(() => expect(field.value).toBe(''));
        expect(q(host, 'friends-add-field')).toBe(field);
    } finally {
        rememberAccount(false);
        vi.unstubAllGlobals();
    }
});

it('links each friend to their own visible fix and drops the shortcut with the marker', async () => {
    const { default: FriendsView } = await import('../../resources/js/components/FriendsView.vue');
    const liveView = await import('../../resources/js/components/LiveWalks.vue');
    const api = fakeApi();
    api.friends.mockResolvedValue({ status: 200, body: { friendships: [wire(1, 'ola'), wire(2, 'kari')] } });
    const at = Date.now();
    const walk = (id: number, located = true) => ({
        source: 'walk-' + id,
        friendship_id: id,
        name: 'Friend',
        username: 'friend' + id,
        server_ms: at,
        valid_until_ms: at + 30000,
        position: located ? { lat: 60, lon: 10, t: at } : null,
        start: { wall: at, mono: performance.now() },
    });
    const state = reactive({
        walks: [walk(2)],
        hidden: new Map<string, unknown>(),
        rechecking: false,
        concealed: false,
    });
    const live = {
        state,
        get positions() {
            return friendPositions({ state: state as unknown as LiveFriends['state'], allowed: this.allowed });
        },
        eligible: () => false,
        allowed: () => true,
        canShow: () => true,
        panel: vi.fn(),
        relationships: vi.fn(),
        show: vi.fn(async () => false),
    };
    const me = { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } };
    const ctl = { state: { account: { kind: 'account', me }, live, recorder: { phase: 'idle' } } };
    rememberAccount(true);
    rememberAccountId(7);
    vi.stubGlobal('fetch', async () => Response.json(me));
    try {
        const host = mountPage(FriendsView, { api, viewerId: 7, open: true, ctl, liveView });
        await vi.waitFor(() => expect(q(host, 'friend-show-2')).not.toBeNull());
        expect(q(host, 'friend-show-1')).toBeNull();
        expect(q(host, 'live-walks')).toBeNull();
        expect(host.querySelector('#friends-list-title')?.textContent).toContain('(2)');
        expect(host.querySelectorAll('[data-testid^="friend-online-"]')).toHaveLength(1);
        expect(q(host, 'friend-online-2')?.textContent).toContain(nb['friends.live_online']);
        expect(q(host, 'friend-online-1')).toBeNull();
        expect(q(host, 'friends-map-help')!.textContent).toContain(nb['friends.map_help']);
        const options = q(host, 'friend-more-2')!;
        expect(options.getAttribute('aria-expanded')).toBe('false');
        expect(q(host, 'friend-remove-2')).toBeNull();
        await press(host, 'friend-more-2');
        expect(options.getAttribute('aria-expanded')).toBe('true');
        expect(q(host, 'live-hide')).not.toBeNull();
        await press(host, 'friend-more-1');
        expect(options.getAttribute('aria-expanded')).toBe('false');
        expect(q(host, 'friend-more-1')?.getAttribute('aria-expanded')).toBe('true');
        const remove = q(host, 'friend-remove-1')!;
        remove.focus();
        const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        remove.dispatchEvent(escape);
        await settle();
        expect(escape.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(q(host, 'friend-more-1'));
        expect(q(host, 'friend-more-1')?.getAttribute('aria-expanded')).toBe('false');
        const motion = easing();
        try {
            await press(host, 'friend-more-1');
            await press(host, 'friend-more-1');
            const actions = q(host, 'friend-remove-1')!.closest('.friend-actions')!;
            expect(actions.hasAttribute('inert')).toBe(true);
            await motion.end();
            expect(q(host, 'friend-remove-1')).toBeNull();
        } finally {
            motion.stop();
        }
        const order = () => [...q(host, 'friends-list')!.querySelectorAll('li')].map((li) => li.dataset.friendship);
        expect(order()).toEqual(['2', '1']);
        const toggle = q(host, 'friend-add-toggle')!;
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(q(host, 'friends-add-field')).toBeNull();
        await press(host, 'friend-add-toggle');
        expect(document.activeElement).toBe(q(host, 'friends-add-field'));
        await type(host, 'draft');
        await press(host, 'friend-add-toggle');
        expect(q(host, 'friends-add-field')).toBeNull();
        await press(host, 'friend-add-toggle');
        expect((q(host, 'friends-add-field') as HTMLInputElement).value).toBe('draft');
        await press(host, 'friend-add-toggle');
        state.walks = [walk(2), walk(1, false)];
        await settle();
        expect(order()).toEqual(['2', '1']);
        expect(q(host, 'friend-online-1')).toBeNull();
        state.walks = [walk(2), walk(1)];
        state.rechecking = true;
        await settle();
        const button = q(host, 'friend-show-2')!;
        button.focus();
        await press(host, 'friend-show-2');
        expect(live.show).not.toHaveBeenCalled();
        expect(button.getAttribute('aria-disabled')).toBe('true');
        state.rechecking = false;
        await settle();
        expect(document.activeElement).toBe(button);
        await press(host, 'friend-show-2');
        expect(live.show).toHaveBeenCalledWith({ source: 'walk-2' });
        state.hidden.set('walk-2', walk(2));
        await settle();
        expect(q(host, 'friend-show-2')).toBeNull();
        expect(document.activeElement).toBe(toggle);
        expect(q(host, 'friend-show-1')).not.toBeNull();
        expect(q(host, 'live-show')).not.toBeNull();
        state.rechecking = true;
        await settle();
        await press(host, 'live-show');
        expect(live.show).toHaveBeenCalledTimes(1);
        state.rechecking = false;
        await settle();
        await press(host, 'live-show');
        expect(live.show).toHaveBeenLastCalledWith({ source: 'walk-2' });
        await press(host, 'friend-more-1');
        const hide = q(host, 'live-hide')!;
        hide.focus();
        state.concealed = true;
        await settle();
        expect(q(host, 'friend-show-1')).toBeNull();
        state.walks = [];
        await settle();
        expect(q(host, 'live-hide')).toBeNull();
        expect(document.activeElement).toBe(toggle);
    } finally {
        rememberAccount(false);
        vi.unstubAllGlobals();
    }
});

it('conceals a removed friend on the manual list result before its badge read finishes', async () => {
    const { default: FriendsView } = await import('../../resources/js/components/FriendsView.vue');
    const api = fakeApi();
    api.friends.mockResolvedValue({ status: 200, body: { friendships: DEFAULT.friendships } });
    const live = {
        state: { walks: [] },
        eligible: () => false,
        panel: vi.fn(),
        relationships: vi.fn(),
        refresh: vi.fn(),
    };
    const me = { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } };
    const ctl = { state: { account: { kind: 'account', me }, live, recorder: { phase: 'idle' } } };
    rememberAccount(true);
    rememberAccountId(7);
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    let wait = false;
    vi.stubGlobal('fetch', async (url: string) => {
        if (wait && url === '/account/me') await held;
        return Response.json(me);
    });
    try {
        const host = mountPage(FriendsView, { api, viewerId: 7, open: true, ctl });
        await vi.waitFor(() => expect(q(host, 'friend-more-1')).not.toBeNull());
        api.friends.mockResolvedValue({ status: 200, body: { friendships: [wire(2, 'kari')] } });
        wait = true;
        await press(host, 'friends-refresh');
        await vi.waitFor(() => expect(live.relationships).toHaveBeenLastCalledWith([2]));
        expect(live.refresh).not.toHaveBeenCalled();
    } finally {
        release();
        await settle();
        rememberAccount(false);
        vi.unstubAllGlobals();
    }
});

it('defers both restored lists when hidden during viewer verification', async () => {
    const api = fakeApi();
    api.friends.mockResolvedValue({ status: 200, body: { friendships: [wire(42, 'anne')] } });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => (finish = resolve));
    const read = vi.fn(async () => {
        await pending;
        return Response.json({ user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } });
    });
    vi.stubGlobal('fetch', read);
    try {
        const host = mount(api);
        window.dispatchEvent(new Event('pagehide'));
        window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
        await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        finish();
        await settle();
        await settle();
        expect(api.friends).not.toHaveBeenCalled();
        expect(api.blocks).not.toHaveBeenCalled();
        Reflect.deleteProperty(document, 'hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.waitFor(() => expect(q(host, 'friend-remove-42')).not.toBeNull());
        expect(api.friends).toHaveBeenCalledOnce();
        expect(api.blocks).toHaveBeenCalledOnce();
    } finally {
        finish();
        Reflect.deleteProperty(document, 'hidden');
        vi.unstubAllGlobals();
    }
});

it('resumes standalone history verification after hidden admission', async () => {
    const api = fakeApi();
    api.friends.mockResolvedValue({ status: 200, body: { friendships: [wire(42, 'anne')] } });
    const read = vi.fn(async () => Response.json({ user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } }));
    vi.stubGlobal('fetch', read);
    try {
        const host = mount(api);
        window.dispatchEvent(new Event('pagehide'));
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
        await settle();
        expect(read).not.toHaveBeenCalled();
        Reflect.deleteProperty(document, 'hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.waitFor(() => expect(q(host, 'friend-remove-42')).not.toBeNull());
        expect(read).toHaveBeenCalledOnce();
    } finally {
        Reflect.deleteProperty(document, 'hidden');
        vi.unstubAllGlobals();
    }
});
it('returns keyboard focus to Retry after marking an activity fails', async () => {
    const { default: RecentActivity } = await import('../../resources/js/components/RecentActivity.vue');
    const activity = async () => ({
        status: 200,
        body: { items: [{ id: 2, name: 'Anne', username: 'anne', kind: 'accepted', read: false }] },
    });
    const host = mountPage(RecentActivity, {
        api: { activity, readActivity: async () => ({ status: 503 }) },
        version: 1,
    });
    await settle();
    q(host, 'activity-read-2')!.focus();
    await press(host, 'activity-read-2');
    expect(document.activeElement).toBe(host.querySelector('button'));
});
it.each([true, false])('consumes a held acceptance once when the model loads (moved %s)', async (moved) => {
    const { default: FriendsView } = await import('../../resources/js/components/FriendsView.vue');
    const api = fakeApi();
    const grant = {
        friendship_id: 21,
        epoch: 1,
        source: '11111111-1111-1111-1111-111111111111',
        uuid: '22222222-2222-2222-2222-222222222222',
    };
    api.friends.mockResolvedValue({ status: 200, body: { friendships: DEFAULT.friendships } });
    api.accept.mockResolvedValue({ status: 200, body: { friendship: wire(21, 'petra'), live_offer: grant } });
    const me = { user: { id: 7 }, badges: { friend_requests: 1, shared_trips: 0 } };
    const state = reactive({ account: { kind: 'account', me }, recorder: { phase: 'idle' }, liveUnavailable: true });
    const live = {
        state: {},
        panel: vi.fn(),
        eligible: () => false,
        relationships: vi.fn(),
        snapshot: vi.fn(),
        show: vi.fn(async () => false),
    };
    rememberAccount(true);
    rememberAccountId(7);
    vi.stubGlobal('fetch', async () => Response.json(me));
    try {
        const host = mountPage(FriendsView, { api, viewerId: 7, open: true, ctl: { state } });
        await vi.waitFor(() => expect(q(host, 'friend-accept-21')).not.toBeNull());
        await press(host, 'friend-accept-21');
        await vi.waitFor(() => expect(q(host, 'friend-more-21')).not.toBeNull());
        if (moved) window.dispatchEvent(new Event('turlink:move-map'));
        Object.assign(state, { live, liveUnavailable: false });
        await settle();
        expect(live.show).toHaveBeenCalledTimes(moved ? 0 : 1);
        expect(live.snapshot).toHaveBeenCalledTimes(moved ? 1 : 0);
        if (moved) expect(live.snapshot).toHaveBeenCalledWith(grant);
    } finally {
        rememberAccount(false);
        vi.unstubAllGlobals();
    }
});

it.each(['first-fix', 'offline', 'interrupted', 'while-accepting', 'visible'])(
    'keeps the standalone receipt for explicit Show across manual refresh (%s)',
    async (mode) => {
        const api = fakeApi();
        const grant = {
            friendship_id: 21,
            epoch: 1,
            source: '11111111-1111-1111-1111-111111111111',
            uuid: '22222222-2222-2222-2222-222222222222',
        };
        api.accept.mockResolvedValue({ status: 200, body: { friendship: wire(21, 'petra'), live_offer: grant } });
        api.friends.mockResolvedValue({ status: 200, body: { friendships: [wire(21, 'petra')] } });
        let finish!: (reply: Reply) => void;
        if (mode === 'while-accepting') api.accept.mockImplementationOnce(() => new Promise((done) => (finish = done)));
        // One reading of the clock. A fix later than `server_ms`, or a lease over 30 s from it, is rightly refused, so
        // a millisecond that ticked between two readings dropped the receipt now and then.
        const at = Date.now();
        vi.stubGlobal('fetch', async (url: string) =>
            url === '/account/live'
                ? mode === 'offline'
                    ? new Response(null, { status: 503 })
                    : Response.json({
                          walks: [
                              {
                                  ...grant,
                                  name: 'Petra',
                                  username: 'petra',
                                  server_ms: at,
                                  valid_until_ms: at + 30000,
                                  projection_version: 1,
                                  position: mode === 'first-fix' ? null : { lat: 60, lon: 10, t: at },
                              },
                          ],
                      })
                : Response.json({ items: [] }),
        );
        try {
            const host = mount(api);
            await press(host, 'friend-accept-21');
            if (mode === 'while-accepting') {
                window.dispatchEvent(new Event('offline'));
                finish({ status: 200, body: { friendship: wire(21, 'petra'), live_offer: grant } });
                await settle();
                window.dispatchEvent(new Event('online'));
            }
            await vi.waitFor(() => expect(q(host, 'friends-show-on-map')).not.toBeNull());
            if (mode === 'interrupted') {
                window.dispatchEvent(new Event('offline'));
                window.dispatchEvent(new Event('online'));
                await settle();
            }
            await press(host, 'friends-refresh');
            expect(q(host, 'friends-show-on-map')).not.toBeNull();
            api.friends.mockResolvedValue({ status: 200, body: { friendships: [] } });
            await press(host, 'friends-refresh');
            expect(q(host, 'friends-show-on-map')).toBeNull();
        } finally {
            vi.unstubAllGlobals();
        }
    },
);

it.each(['matched', 'newer', 'changed'])(
    'reconciles only a matching audience draft while inspection waits (%s)',
    async (draft) => {
        const { default: LiveWalks } = await import('../../resources/js/components/LiveWalks.vue');
        let finish!: (value: Reply) => void;
        let confirmed: (() => void) | undefined;
        const share = vi.fn((_: unknown, __: unknown, accept?: () => void) => {
            confirmed = accept;
            return new Promise<Reply>((done) => (finish = done));
        });
        const state = reactive({
            owner: { active: true, version: 'a', audience: [{ id: 1, state: 'accepted' }] },
            walks: [],
        });
        const friendships = reactive(
            [1, 2].map((id) => ({ id, name: 'Person ' + id, username: 'person' + id, state: 'accepted' })),
        );
        const host = mountPage(
            LiveWalks,
            { live: { state, eligible: () => true, share }, recording: true, disabled: false, friendships },
            { locale: 'en', messages: en },
        );
        const choices = host.querySelectorAll<HTMLInputElement>(
            '[data-testid="live-all"], [data-testid^="live-recipient-"]',
        );
        choices[2]!.click();
        await settle();
        await press(host, 'live-confirm');
        expect(share).toHaveBeenCalledOnce();
        if (draft === 'changed') {
            friendships.pop();
            await settle();
            state.owner.version = 'b';
            confirmed?.();
            finish({ status: 200 });
            await settle();
            expect(host.textContent).toContain(en['friends.changed']);
            expect((q(host, 'live-confirm') as HTMLButtonElement).disabled).toBe(true);
            return;
        }
        if (draft === 'matched') {
            state.owner.audience.push({ id: 2, state: 'accepted' });
            state.owner.version = 'b';
            confirmed?.();
            await settle();
            expect(host.textContent).not.toContain(en['friends.changed']);
            expect(choices[1]!.checked && choices[2]!.checked).toBe(true);
            finish({ status: 200 });
            await settle();
            expect(choices[1]!.checked && choices[2]!.checked).toBe(true);
            return;
        }
        state.owner.version = 'b';
        await settle();
        choices[2]!.click();
        await settle();
        confirmed?.();
        finish({ status: 200 });
        await settle();
        state.owner.version = 'c';
        await settle();
        expect((q(host, 'live-confirm') as HTMLButtonElement).disabled).toBe(true);
        expect(host.textContent).toContain(en['friends.changed']);
    },
);

it.each(['waiting', 'hidden', 'replaced'])(
    'preserves one manual Friends refresh during a cooldown (%s)',
    async (stage) => {
        const { default: FriendsView } = await import('../../resources/js/components/FriendsView.vue');
        const api = fakeApi();
        const live = {
            state: { walks: [] },
            eligible: () => false,
            panel: vi.fn(),
            relationships: vi.fn(),
            refresh: vi.fn(),
        };
        const me = { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } };
        const refreshShared = vi.fn();
        const ctl = {
            state: { account: { kind: 'account', me }, live, recorder: { phase: 'idle' } },
            trips: { refreshShared },
        };
        const badges = vi.fn(async () => Response.json(me));
        vi.useFakeTimers();
        rememberAccount(true);
        rememberAccountId(7);
        localStorage.setItem('turlink-wait-7', String(Date.now() + 3000));
        vi.stubGlobal('fetch', badges);
        try {
            const host = mountPage(FriendsView, { api, viewerId: 7, open: true, ctl });
            await press(host, 'friends-refresh');
            expect(api.friends).not.toHaveBeenCalled();
            if (stage !== 'waiting') {
                Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
                document.dispatchEvent(new Event('visibilitychange'));
            }
            await vi.advanceTimersByTimeAsync(3001);
            if (stage !== 'waiting') {
                expect(api.friends).not.toHaveBeenCalled();
                expect(badges).not.toHaveBeenCalled();
                if (stage === 'replaced') rememberAccountId(8);
                Reflect.deleteProperty(document, 'visibilityState');
                document.dispatchEvent(new Event('visibilitychange'));
                await vi.advanceTimersByTimeAsync(0);
            }
            await settle();
            const calls = stage === 'replaced' ? 0 : 1;
            for (const read of [api.friends, api.blocks, badges, live.refresh, refreshShared])
                expect(read).toHaveBeenCalledTimes(calls);
        } finally {
            Reflect.deleteProperty(document, 'visibilityState');
            rememberAccount(false);
            clearAccountUpdates(7);
            vi.unstubAllGlobals();
            vi.useRealTimers();
        }
    },
);

it.each(['waiting', 'hidden', 'replaced'])(
    'keeps a manual Friends refresh through a cooldown that another tab starts during its list read (%s)',
    async (stage) => {
        const { default: FriendsView } = await import('../../resources/js/components/FriendsView.vue');
        const api = fakeApi();
        const live = {
            state: { walks: [] },
            eligible: () => false,
            panel: vi.fn(),
            relationships: vi.fn(),
            refresh: vi.fn(),
        };
        const me = { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } };
        const ctl = {
            state: { account: { kind: 'account', me }, live, recorder: { phase: 'idle' } },
            trips: { refreshShared: vi.fn() },
        };
        vi.useFakeTimers();
        rememberAccount(true);
        rememberAccountId(7);
        const badges = vi.fn(async () => Response.json(me));
        vi.stubGlobal('fetch', badges);
        try {
            const host = mountPage(FriendsView, { api, viewerId: 7, open: true, ctl });
            // The opening read holds the button until it is done.
            await vi.advanceTimersByTimeAsync(0);
            expect((q(host, 'friends-refresh') as HTMLButtonElement).disabled).toBe(false);
            badges.mockImplementationOnce(async () => {
                localStorage.setItem('turlink-wait-7', String(Date.now() + 3000));
                return Response.json(me);
            });
            await press(host, 'friends-refresh');
            await vi.advanceTimersByTimeAsync(0);
            expect(badges).toHaveBeenCalledTimes(2);
            // Asking now would only be refused, and without a socket nothing would ask again.
            expect(live.refresh).not.toHaveBeenCalled();
            if (stage !== 'waiting') {
                Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
                document.dispatchEvent(new Event('visibilitychange'));
            }
            await vi.advanceTimersByTimeAsync(3001);
            if (stage !== 'waiting') {
                expect(live.refresh).not.toHaveBeenCalled();
                if (stage === 'replaced') rememberAccountId(8);
                Reflect.deleteProperty(document, 'visibilityState');
                document.dispatchEvent(new Event('visibilitychange'));
                await vi.advanceTimersByTimeAsync(0);
            }
            await settle();
            expect(live.refresh).toHaveBeenCalledTimes(stage === 'replaced' ? 0 : 1);
        } finally {
            Reflect.deleteProperty(document, 'visibilityState');
            rememberAccount(false);
            clearAccountUpdates(7);
            vi.unstubAllGlobals();
            vi.useRealTimers();
        }
    },
);

it.each(['refresh', 'request', 'row', 'failure', 'invalid badges', 'wrong viewer', 'missing header', 'failed list'])(
    'uses only this Friends action’s verified badge read for recording Follow (%s)',
    async (action) => {
        const { default: FriendsView } = await import('../../resources/js/components/FriendsView.vue');
        const api = fakeApi();
        api.friends.mockResolvedValue({ status: 200, body: { friendships: DEFAULT.friendships } });
        const me = { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } };
        const revisions: (string | undefined)[] = [];
        const trips = {
            checkingSharedFollow: () => true,
            refreshShared: async (_current: () => boolean, proof?: Promise<string | undefined>) => {
                const revision = await proof;
                if (_current()) revisions.push(revision);
            },
        };
        const ctl = {
            state: { account: { kind: 'account', me }, recorder: { phase: 'recording', trip: { uuid: 'one' } } },
            trips,
            accountMismatch: vi.fn(),
        };
        const sent: (string | null)[] = [];
        const revision = 'a'.repeat(64);
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            expect(url).toBe('/account/me');
            sent.push(new Headers(init.headers).get('X-Shared-Revision'));
            const initial = sent.length === 1;
            if (!initial && action === 'wrong viewer')
                return Response.json({ ...me, user: { id: 8 } }, { headers: { 'X-Shared-Revision': revision } });
            return Response.json(!initial && action === 'invalid badges' ? { ...me, badges: null } : me, {
                status: !initial && action === 'failure' ? 503 : 200,
                headers:
                    !initial && action === 'missing header'
                        ? {}
                        : { 'X-Shared-Revision': initial ? 'b'.repeat(64) : revision },
            });
        });
        rememberAccount(true);
        rememberAccountId(7);
        try {
            const host = mountPage(FriendsView, { api, viewerId: 7, open: true, ctl });
            await settle();
            await settle();
            expect(revisions).toEqual(['b'.repeat(64)]);
            revisions.length = 0;
            if (action === 'request') {
                await press(host, 'friend-add-toggle');
                await type(host, 'nina');
                await submit(host);
            } else if (action === 'row') await press(host, 'friend-accept-21');
            else {
                if (action === 'failed list') api.friends.mockResolvedValueOnce({ status: 503 });
                await press(host, 'friends-refresh');
            }
            await settle();
            await settle();
            if (action === 'wrong viewer') {
                expect(ctl.accountMismatch).toHaveBeenCalledOnce();
                expect(revisions).toEqual([]);
            } else expect(revisions).toEqual([['refresh', 'request', 'row'].includes(action) ? revision : undefined]);
            expect(sent).toHaveLength(action === 'failed list' ? 1 : 2);
            if (action !== 'failed list') expect(sent.at(-1)).toBe('1');
        } finally {
            rememberAccount(false);
            vi.unstubAllGlobals();
        }
    },
);

it.each(['withdrawn', 'changed', 'unchanged', 'idle'])(
    'an opening and reopening Friends applies each authorized Follow decision without a manual press (%s)',
    async (result) => {
        const { default: FriendsView } = await import('../../resources/js/components/FriendsView.vue');
        const view = reactive({ open: true });
        const api = fakeApi();
        const me = { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } };
        const revision = 'b'.repeat(64);
        const applied: (string | undefined)[] = [];
        const trips = {
            checkingSharedFollow: () => result !== 'idle',
            refreshShared: async (_fresh: () => boolean, proof?: Promise<string | undefined>) => {
                applied.push(await proof);
            },
        };
        const ctl = { state: { account: { kind: 'account', me } }, trips };
        const expected = result === 'withdrawn' ? undefined : result === 'changed' ? 'c'.repeat(64) : revision;
        let opened = 0;
        vi.stubGlobal('fetch', async (url: string) => {
            expect(url).toBe('/account/me');
            const value = ++opened === 1 ? revision : expected;
            return Response.json(me, { headers: value ? { 'X-Shared-Revision': value } : {} });
        });
        rememberAccount(true);
        rememberAccountId(7);
        try {
            mountPage({ render: () => h(FriendsView as never, { ...view, api, viewerId: 7, ctl }) });
            await vi.waitFor(() => expect(opened).toBe(1));
            await settle();
            view.open = false;
            await settle();
            view.open = true;
            await vi.waitFor(() => expect(opened).toBe(2));
            await settle();
            expect(applied).toEqual(result === 'idle' ? [] : [revision, expected]);
        } finally {
            rememberAccount(false);
            vi.unstubAllGlobals();
        }
    },
);

it.each(['friends', 'blocks', 'held blocks'])(
    'reserves the shared permission deadline before an automatic Friends list can fail (%s)',
    async (failure) => {
        const { default: FriendsView } = await import('../../resources/js/components/FriendsView.vue');
        const api = fakeApi();
        if (failure === 'friends') api.friends.mockResolvedValue({ status: 503 });
        else if (failure === 'blocks') api.blocks.mockResolvedValue({ status: 503 });
        else api.blocks.mockImplementation(() => new Promise(() => {}));
        const me = { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } };
        const trips = { checkingSharedFollow: () => true, sharedHint: vi.fn(), refreshShared: vi.fn() };
        const ctl = { state: { account: { kind: 'account', me } }, trips };
        const read = vi.fn();
        vi.stubGlobal('fetch', read);
        rememberAccount(true);
        rememberAccountId(7);
        try {
            mountPage(FriendsView, { api, viewerId: 7, open: true, ctl });
            await settle();
            expect(trips.sharedHint).toHaveBeenCalledBefore(api.friends);
            expect(trips.sharedHint.mock.calls[0]![0]()).toBe(true);
            expect(read).not.toHaveBeenCalled();
        } finally {
            rememberAccount(false);
            vi.unstubAllGlobals();
        }
    },
);

it.each(['unchanged', 'withdrawn', 'failed'])(
    'a superseding finder acknowledgement owns the recording permission decision (%s)',
    async (phase) => {
        const { default: FriendsView } = await import('../../resources/js/components/FriendsView.vue');
        const api = fakeApi();
        const me = { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } };
        const revision = 'e'.repeat(64);
        let version = 0;
        const verified: (string | undefined)[] = [];
        const trips = {
            checkingSharedFollow: () => true,
            sharedHint: () => {},
            refreshShared: async (current: () => boolean, proof?: Promise<string | undefined>) => {
                const mine = ++version;
                const value = await proof;
                if (current() && mine === version) verified.push(value);
            },
        };
        const ctl: { state: unknown; trips: typeof trips; refreshBadges?: () => Promise<Reply> } = {
            state: { account: { kind: 'account', me } },
            trips,
        };
        let finish!: (reply: Response) => void;
        const checks: (string | null)[] = [];
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            expect(url).toBe('/account/me');
            const header = new Headers(init.headers).get('X-Shared-Revision');
            checks.push(header);
            if (checks.length === 1) return new Promise<Response>((done) => (finish = done));
            return Response.json(me, {
                status: phase === 'failed' ? 503 : 200,
                headers: header && phase !== 'withdrawn' ? { 'X-Shared-Revision': revision } : {},
            });
        });
        rememberAccount(true);
        rememberAccountId(7);
        try {
            mountPage(FriendsView, { api, viewerId: 7, open: true, ctl });
            await settle();
            await ctl.refreshBadges!();
            await settle();
            const expected = phase === 'unchanged' ? revision : undefined;
            expect(checks).toEqual(['1', '1']);
            expect(verified).toEqual([expected]);
            finish(Response.json(me, { headers: { 'X-Shared-Revision': 'd'.repeat(64) } }));
            await settle();
            expect(verified).toEqual([expected]);
        } finally {
            rememberAccount(false);
            vi.unstubAllGlobals();
        }
    },
);

it('shows a new incoming request on the open Friends page without a socket', async () => {
    rememberAccount(true);
    rememberAccountId(7);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const updates = vi.fn(() => new Response(null, { status: 204 }));
    const friends = vi.fn(() => Response.json({ friendships: [wire(60, 'mona', 'pending', 'incoming')] }));
    vi.stubGlobal('fetch', async (url: string) => {
        if (url === '/account/updates') return updates();
        if (url === '/account/friends') return friends();
        if (url === '/account/blocks') return Response.json({ blocks: [] });
        return Response.json({ items: [], next: null });
    });
    try {
        const host = mount(fakeApi(), { ...DEFAULT, api: undefined });
        await vi.waitFor(() => expect(updates).toHaveBeenCalledOnce());
        await press(host, 'friend-add-toggle');
        await type(host, 'nina');
        expect(q(host, 'friend-accept-60')).toBeNull();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(q(host, 'friend-accept-60')).not.toBeNull();
        expect((q(host, 'friends-add-field') as HTMLInputElement).value).toBe('nina');
        unmountPages();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(friends).toHaveBeenCalledOnce();
    } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        localStorage.clear();
    }
});
