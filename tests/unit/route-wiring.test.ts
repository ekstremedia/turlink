// The route catalogue's client on the map page as it is put together (`routes/discovery.ts`): the page's real session
// (`record/session.ts`, with its `storage` listener) and controller, so that what ends a search is what really changes on
// the page. Only the browser's adapters, the device's database, the core and the server are stand-ins. Everything is made up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { openRouteClient } from '../../resources/js/routes/discovery';
import { openSession, type Session } from '../../resources/js/record/session';
import { rememberAccount, rememberAccountId } from '../../resources/js/account';
import { memoryStore } from '../../resources/js/record/store';
import type { Zone } from '../../resources/js/record/types';
import { browseNothing, followsNothing, friendsNothing, sharesNothing } from './browse-fakes';
import { fakeServer, haversine } from './record-support';

const fake = vi.hoisted(() => ({ store: null as unknown, api: null as unknown }));

vi.mock('../../resources/js/record/api', async (original) => ({
    ...(await original<typeof import('../../resources/js/record/api')>()),
    createAccountApi: () => fake.api,
}));
vi.mock('../../resources/js/record/store', async (original) => ({
    ...(await original<typeof import('../../resources/js/record/store')>()),
    idbStore: async () => fake.store,
}));
vi.mock('../../resources/js/record/browser', () => ({
    createSharedGeo: () => ({ watch: () => () => {}, permission: async () => 'granted' }),
    createSyncLock: () => undefined,
    createTabLock: () => ({ acquire: async () => true, release: () => {}, held: async () => false }),
    createWakeLock: () => ({ acquire: async () => {}, release: () => {} }),
}));
vi.mock('../../resources/js/record/core', async (original) => ({
    ...(await original<typeof import('../../resources/js/record/core')>()),
    recordCore: async () => ({
        ...followsNothing,
        distance: haversine,
        ascent: () => null,
        gpx: () => new Uint8Array(),
    }),
}));

const ME = {
    user: { id: 7, name: 'Kari', username: 'kari', email: 'kari@example.test' },
    badges: { friend_requests: 0, shared_trips: 0 },
    settings: {},
};
const VIEW = { west: 10.0613, south: 60.0012, east: 10.1304, north: 60.0187 };
/** A zone in the view: the catalogue’s routes are public and it is not asked. */
const HOME = { lat: 60.01, lon: 10.09, radius: 200 };
const answer = {
    revision: '12',
    results: [],
    next_cursor: 'c1',
    notice: { attribution: '© Kartverket', licence_url: '', source_url: '' },
};

let session: Session | null = null;
let store: ReturnType<typeof memoryStore>;

beforeEach(() => {
    localStorage.clear();
    store = memoryStore();
    fake.store = store;
    fake.api = {
        ...fakeServer().api,
        me: async () => ({ status: 200, body: ME }),
        list: async () => ({ status: 200, body: { trips: [], full: true, server_time: 'T' } }),
        seqTrack: async () => ({ status: 404 }),
        saveMapChoices: async () => ({ status: 200 }),
        logout: async () => ({ status: 204 }),
        ...browseNothing,
        ...sharesNothing,
        ...friendsNothing,
    };
    rememberAccount(true);
    rememberAccountId(7);
});
afterEach(() => {
    session?.dispose();
    session = null;
    rememberAccount(false);
});

/** A signed-in map page with a search answered and its next page on the way, which only an abort ends. */
async function searching() {
    session = await openSession({ lang: () => 'nb', t: ((key: string) => key) as never, navigate: () => {} });
    await session.started;
    const { controller } = session;
    expect(controller.state.account.owner).toBe('a7');
    const sent: AbortSignal[] = [];
    const client = openRouteClient(controller, {
        fetch: (async (_url: string, init: RequestInit) => {
            sent.push(init.signal!);
            if (sent.length === 1) return new Response(JSON.stringify(answer));
            return new Promise((_resolve, reject) =>
                init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
            );
        }) as typeof fetch,
    });
    const cleared = vi.fn();
    client.onCleared(cleared);
    expect(await client.search({ view: VIEW })).toMatchObject({ ok: true });
    const pending = client.next();
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    return { controller, client, cleared, pending, signal: sent[1]! };
}

const otherTab = (key: string) => window.dispatchEvent(new StorageEvent('storage', { key }));

describe('on the map page as it is put together', () => {
    it.each([
        [
            'a walk is begun',
            async (it: Awaited<ReturnType<typeof searching>>) => {
                await store.putMeta('zone-offered', 'upload');
                await it.controller.pressRecord();
                expect(it.controller.recorder.state.phase).toBe('recording');
            },
        ],
        [
            'another tab logs out',
            async () => {
                rememberAccount(false);
                otherTab('turlink-account-id');
            },
        ],
    ])('a search ends when %s', async (_name, change) => {
        const it = await searching();

        await change(it);

        await vi.waitFor(() => expect(it.signal.aborted).toBe(true));
        expect(await it.pending).toEqual({ ok: false, why: 'ended' });
        expect(it.cleared).toHaveBeenCalledTimes(1);
        expect(await it.client.next()).toEqual({ ok: false, why: 'no_search' });
        it.client.dispose();
    });

    it.each([
        ['here', async (it: Awaited<ReturnType<typeof searching>>) => void (await it.controller.addZone(HOME))],
        [
            'in another tab',
            async () => {
                const zone: Zone = { id: 1, ...HOME, shift: { bearing: 0, fraction: 0.3 } };
                await store.putZone(zone);
                otherTab('turlink-zones-changed');
            },
        ],
    ])('a search goes on when a hidden zone is drawn over its view %s', async (_name, change) => {
        const it = await searching();

        await change(it);
        await vi.waitFor(() => expect(it.controller.state.zones).toHaveLength(1));

        expect([it.signal.aborted, it.cleared.mock.calls.length]).toEqual([false, 0]);
        it.client.dispose();
        expect(await it.pending).toEqual({ ok: false, why: 'ended' });
    });
});
