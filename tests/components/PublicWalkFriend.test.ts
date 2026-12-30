// The public walk names a walker. Only the visitor's private session can send a friend request.
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';
import { rememberAccount } from '../../resources/js/account';
import PublicWalkFriend from '../../resources/js/components/PublicWalkFriend.vue';
import { mountPage, nextTick, unmountPages } from './mount';

const send = vi.fn<typeof fetch>();
const walker = 'walker';
const account = (username = 'visitor') => Response.json({ user: { id: 7, username } });
const pair = (state: string, direction = 'outgoing') => ({
    id: 5,
    state,
    direction,
    user: { username: walker, name: 'Walker' },
});
const mount = () => mountPage(PublicWalkFriend, { username: walker });
const button = (host: HTMLElement, action = 'friend') =>
    host.querySelector<HTMLButtonElement>(`[data-testid="walk-${action}"]`);

beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () {
        this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
        this.open = false;
    };
    vi.stubGlobal('fetch', send.mockReset());
    rememberAccount(true);
});
afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    delete document.documentElement.dataset.account;
});

async function show(pairs: ReturnType<typeof pair>[] = []) {
    send.mockResolvedValueOnce(account()).mockResolvedValueOnce(Response.json({ friendships: pairs }));
    const host = mount();
    await vi.waitFor(() => expect(button(host)).toBeTruthy());
    expect(send).toHaveBeenCalledTimes(1);
    button(host)!.click();
    await vi.waitFor(() =>
        expect(host.querySelector('dialog[open]')?.textContent).not.toContain(nb['friends.loading']),
    );
    expect(send).toHaveBeenCalledTimes(2);
    return host;
}

it('offers guests registration without a lookup or a write', async () => {
    rememberAccount(false);
    const host = mount();
    button(host)!.click();
    await nextTick();
    const dialog = host.querySelector('dialog[open]')!;
    expect(dialog.textContent).toContain('@walker');
    const register = dialog.querySelector('a[href="/opprett-konto"]')!;
    expect(register.textContent).toContain(nb['nav.register']);
    expect(register.getAttribute('target')).toBe('_blank');
    expect(register.getAttribute('rel')).toBe('noopener noreferrer');
    expect(button(host, 'friend-confirm')).toBeNull();
    expect(send).not.toHaveBeenCalled();
});

it('offers no request to the walker or an expired account', async () => {
    for (const reply of [account(walker), Response.json({ message: 'api.error.unauthenticated' }, { status: 401 })]) {
        rememberAccount(true);
        send.mockResolvedValueOnce(reply);
        const host = mount();
        await vi.waitFor(() => expect(reply.bodyUsed).toBe(true));
        expect(button(host)).toBeNull();
        unmountPages();
    }
});

it('sends only the public username from the verified account after confirmation', async () => {
    const host = await show();
    expect(host.textContent).toContain('@walker');
    send.mockResolvedValueOnce(Response.json({ friendship: pair('pending') }, { status: 201 }));
    const confirm = button(host, 'friend-confirm')!;
    expect(confirm.textContent).toContain('Send invitasjon');
    confirm.click();
    confirm.click();
    await vi.waitFor(() => expect(host.textContent).toContain(nb['friends.request_sent'].replace('{name}', '@walker')));
    expect(send).toHaveBeenCalledTimes(3);
    const [url, init] = send.mock.calls[2]!;
    expect(url).toBe('/account/friends');
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('X-Expected-Account')).toBe('7');
    expect(init?.body).toBe(JSON.stringify({ username: walker }));
});

it.each([
    ['accepted', 'friends.already'],
    ['pending', 'friends.request_sent'],
] as const)('does not send a second request for an %s relationship', async (state, key) => {
    const host = await show([pair(state)]);
    expect(host.textContent).toContain(nb[key].replace('{name}', '@walker'));
    expect(button(host, 'friend-confirm')).toBeNull();
});

it('asks permission to accept an incoming request and acts only on the observed friendship', async () => {
    const host = await show([pair('pending', 'incoming')]);
    const confirm = button(host, 'friend-confirm')!;
    expect(host.textContent).toContain('@walker har sendt deg en venneforespørsel.');
    expect(confirm.textContent).toContain('Bli venner');
    send.mockResolvedValueOnce(Response.json({ friendship: pair('accepted', 'incoming') }));
    confirm.click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    expect(send.mock.calls[2]![0]).toBe('/account/friends/5/conditional/accept');
    await vi.waitFor(() => expect(host.textContent).toContain(nb['friends.now_friends'].replace('{name}', '@walker')));
});

it('keeps the single unavailable refusal without disclosing why', async () => {
    const host = await show();
    send.mockResolvedValueOnce(
        Response.json({ errors: { username: ['api.error.friend_unavailable'] } }, { status: 422 }),
    );
    button(host, 'friend-confirm')!.click();
    await vi.waitFor(() => expect(host.textContent).toContain(nb['api.error.friend_unavailable']));
});

it('drops the confirmation after logout in another tab without making a write', async () => {
    const host = await show();
    const confirm = button(host, 'friend-confirm')!;
    rememberAccount(false);
    window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-account' }));
    confirm.click();
    await nextTick();
    expect(button(host)).toBeTruthy();
    expect(button(host, 'friend-confirm')).toBeNull();
    expect(host.querySelector('dialog[open]')).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
});

it('retires the action on a server-side account change instead of posting a second time', async () => {
    const host = await show();
    send.mockResolvedValueOnce(new Response(null, { status: 412, headers: { 'X-Account-Mismatch': '1' } }));
    button(host, 'friend-confirm')!.click();
    await vi.waitFor(() => expect(button(host)).toBeNull());
    expect(host.querySelector('dialog[open]')).toBeNull();
    expect(send).toHaveBeenCalledTimes(3);
});
