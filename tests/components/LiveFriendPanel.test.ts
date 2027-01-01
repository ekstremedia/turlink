// The panel of one friend who walks now (`components/map/LiveFriendPanel.vue`), over a model that only holds what it shows. The rules
// of the model are `tests/unit/live-friends.test.ts`.
import { reactive } from 'vue';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import LiveFriendPanel from '../../resources/js/components/map/LiveFriendPanel.vue';
import { startRead, type LiveWalk } from '../../resources/js/trips/live-walk';
import en from '../../lang/en.json';
import { mountPage, nextTick, unmountPages } from './mount';

afterEach(unmountPages);

function open() {
    const now = Date.now();
    const walk: LiveWalk = {
        uuid: 'u',
        source: 's',
        friendship_id: 1,
        username: 'synthetic',
        name: 'Synthetic',
        epoch: 1,
        projection_version: 1,
        position: { lon: 8.3, lat: 61.6, t: now },
        server_ms: now,
        valid_until_ms: now + 30_000,
        start: startRead(),
    };
    // A public site has no socket, so `connected` is never true there.
    const state = reactive({
        profile: walk as LiveWalk | undefined,
        trail: null,
        now,
        connected: false,
        polled: true,
        disconnected: false,
        concealed: false,
    });
    const shared = reactive({ walks: true, allowed: true });
    const live = {
        state,
        allowed: () => shared.allowed,
        visibleFriend: () => (state.concealed || !shared.walks ? undefined : walk),
        dismiss: () => {},
        drive: () => {},
    };
    const say = vi.fn();
    const host = mountPage(
        LiveFriendPanel,
        { live, ui: { friendsOpen: false, weatherOpen: false, say }, ctl: { state: { panel: 'none' } } },
        { locale: 'en', messages: en },
    );
    return { host, state, shared, say };
}

it('says that the friend is disconnected only while that is so', async () => {
    const { host, state } = open();
    expect(host.textContent).toContain('Synthetic');
    expect(host.textContent).not.toContain(en['map.live.disconnected']);
    state.disconnected = true;
    await nextTick();
    expect(host.textContent).toContain(en['map.live.disconnected']);
});

it('comes back with the focus it had when the walk is confirmed again, and takes none that has moved on', async () => {
    const { host, state } = open();
    const close = () => host.querySelector<HTMLElement>('[data-testid="live-friend-close"]');
    const confirm = async () => {
        state.concealed = true;
        await nextTick();
        expect(close()).toBeNull();
        state.concealed = false;
        await nextTick();
        await nextTick();
    };
    close()!.focus();
    await confirm();
    expect(document.activeElement).toBe(close());

    const elsewhere = document.body.appendChild(document.createElement('button'));
    elsewhere.focus();
    await confirm();
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
});

it('says once, and neutrally, that a friend is no longer shown, and nothing when the person closed the panel', async () => {
    const gone = open();
    gone.shared.walks = false;
    gone.state.profile = undefined;
    await nextTick();
    expect(gone.say.mock.calls).toEqual([['Synthetic is no longer shown on the map.']]);

    const closed = open();
    closed.state.profile = undefined;
    await nextTick();
    expect(closed.say).not.toHaveBeenCalled();

    // Signed out, or friends hidden: the map has said that itself.
    const hidden = open();
    hidden.shared.allowed = hidden.shared.walks = false;
    hidden.state.profile = undefined;
    await nextTick();
    expect(hidden.say).not.toHaveBeenCalled();
});
