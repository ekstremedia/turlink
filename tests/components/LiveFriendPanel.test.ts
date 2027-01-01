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
        walks: [walk],
        hidden: new Map<string, LiveWalk>(),
        rendererFailed: false,
        answered: 1,
        place: null as unknown,
        now,
        connected: false,
        polled: true,
        disconnected: false,
        concealed: false,
    });
    const shared = reactive({ allowed: true });
    const live = {
        state,
        allowed: () => shared.allowed,
        visibleFriend: () => (state.concealed ? undefined : state.walks[0]),
        dismiss: () => {},
        drive: () => {},
    };
    const say = vi.fn();
    const host = mountPage(
        LiveFriendPanel,
        { live, ui: { friendsOpen: false, weatherOpen: false, say }, ctl: { state: { panel: 'none' } } },
        { locale: 'en', messages: en },
    );
    return { host, state, shared, say, walk };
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

it('hands the focus on when the walk ends while the panel waits out of sight', async () => {
    const button = document.body.appendChild(document.createElement('button'));
    button.dataset.testid = 'map-friends';
    const { host, state } = open();
    host.querySelector<HTMLElement>('[data-testid="live-friend-close"]')!.focus();
    state.concealed = true;
    await nextTick();
    expect(document.activeElement).toBe(document.body);
    state.profile = undefined;
    await nextTick();
    expect(document.activeElement).toBe(button);
    button.remove();
});

/** An answered list of walks: what the map shows after it is so. */
async function answer({ state }: ReturnType<typeof open>, walks: LiveWalk[]) {
    state.walks = walks;
    state.answered++;
    await nextTick();
    await nextTick();
}
const came = (host: HTMLElement) => host.querySelector('[data-testid="live-friend-came"]')!.textContent;

it('says who has come to the map and, once and neutrally, who has gone from it, with the panel open or not', async () => {
    vi.useFakeTimers();
    try {
        const map = open();
        map.state.profile = undefined;
        expect(came(map.host)).toBe('');
        await vi.advanceTimersByTimeAsync(1000);
        expect(came(map.host)).toBe('Now on the map: Synthetic');
        // A list that is not answered yet says nothing: a marker can be away for a moment.
        map.state.walks = [];
        await nextTick();
        expect(map.say).not.toHaveBeenCalled();
        await answer(map, [map.walk]);
        expect(map.say).not.toHaveBeenCalled();
        await answer(map, []);
        await answer(map, []);
        expect(map.say.mock.calls).toEqual([['Synthetic is no longer shown on the map.']]);
        expect(came(map.host)).toBe('');
        await answer(map, [map.walk]);
        expect(came(map.host)).toBe('Now on the map: Synthetic');
    } finally {
        vi.useRealTimers();
    }
});

it('says nothing of a friend the person has hidden, nor while friends are not shown', async () => {
    const map = open();
    await answer(map, [map.walk]);
    map.state.hidden = new Map([['s', map.walk]]);
    await answer(map, []);
    map.state.hidden = new Map();
    await answer(map, []);
    expect(map.say).not.toHaveBeenCalled();

    const away = open();
    await answer(away, [away.walk]);
    away.shared.allowed = false;
    await answer(away, []);
    expect(away.say).not.toHaveBeenCalled();
});

it('says where the friend is, by the nearest name on the map or by the coordinates', async () => {
    const { host, state } = open();
    const place = () => host.querySelector('[data-testid="live-friend-place"]')?.textContent?.replace(/\s+/g, ' ');
    expect(place()).toBeUndefined();
    state.place = { source: 's', at: [8.3, 61.6], near: { name: 'Gjendebu', awayM: 1112 } };
    await nextTick();
    expect(place()).toBe('The last position is 1.1 km from Gjendebu, the nearest name on the map.');
    state.place = { source: 's', at: [8.3, 61.6], near: null };
    await nextTick();
    expect(place()).toBe('The last position is 61.6° north, 8.3° east.');
});
