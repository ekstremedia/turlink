// How the map page finds out whose it is without being told by the server: the page is the same document for everyone
// (cacheable, no cookie), so the browser asks `GET /account/me`, and only when `turlink-account` says someone signed in here.
// And what it does when the answer does not come: it must never hand one account's walks to the next person on the browser.
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createDiscovery, type Discovered } from '../../resources/js/record/account';
import { memoryStore } from '../../resources/js/record/store';
import { GUEST, accountOwner } from '../../resources/js/record/types';
import { tripRecord } from './record-support';
import type { Reply } from '../../resources/js/record/sync';

const ME = {
    user: { id: 7, name: 'Kari', username: 'kari', email: 'kari@example.test' },
    badges: { friend_requests: 0, shared_trips: 0 },
};

/** The hint and the remembered id as `localStorage` keeps them: the id is only ever read while the hint is set. */
function browser(hint: boolean, remembered: number | null = null) {
    // `generation` is the counter that every login and logout (any tab) bumps; see `accountGeneration` in `account.ts`.
    const state = { hint, remembered, generation: 0 };
    return {
        state,
        hint: () => state.hint,
        clearHint: () => {
            state.hint = false;
            state.remembered = null;
            state.generation++;
        },
        remembered: {
            get: () => (state.hint ? state.remembered : null),
            set: (id: number | null) => void (state.remembered = id),
            generation: () => state.generation,
        },
    };
}

function setup(hint: boolean, replies: Array<Reply | Promise<Reply>>, remembered: number | null = null) {
    const store = memoryStore();
    const page = browser(hint, remembered);
    let asked = 0;
    const removing: string[] = [];
    const late: Discovered[] = [];
    const api = { me: async () => (asked++, replies.shift() ?? { status: 0 }) };
    const discovery = createDiscovery({
        hint: page.hint,
        clearHint: page.clearHint,
        remembered: page.remembered,
        api,
        store,
        beforeRemove: async (owner) => void removing.push(owner),
        onLate: (found) => void late.push(found),
    });
    return { store, page, discovery, removing, late, asked: () => asked };
}

afterEach(() => vi.useRealTimers());

describe('a guest', () => {
    it('makes no account request at all, and is a guest', async () => {
        const it = setup(false, []);
        expect(await it.discovery.discover()).toEqual({ kind: 'guest', owner: GUEST });
        expect(it.asked()).toBe(0);
    });

    it('is nobody’s: a remembered id with no hint is forgotten (the hint being absent means nobody is remembered)', async () => {
        const it = setup(false, [], 7);
        await it.discovery.discover();
        expect(it.page.state.remembered).toBeNull();
    });
});

describe('a device that has someone signed in', () => {
    it('asks once, is the account, and remembers which one for a visit with no network', async () => {
        const it = setup(true, [{ status: 200, body: ME }]);
        const found = await it.discovery.discover();

        expect(found).toEqual({ kind: 'account', owner: accountOwner(7), me: ME });
        expect(it.asked()).toBe(1);
        expect(it.page.state.remembered).toBe(7);
    });

    it('is a guest again, with the hint cleared and nobody remembered, on a plain 401: the hint was stale', async () => {
        const it = setup(true, [{ status: 401, body: { message: 'api.error.unauthenticated' } }], 7);
        await it.store.putTrip(tripRecord('a', accountOwner(7)));

        expect(await it.discovery.discover()).toEqual({ kind: 'guest', owner: GUEST });
        expect(it.page.state.hint).toBe(false);
        expect(it.page.state.remembered).toBeNull();
        // The walks the device holds for the account stay, locked to it (R23): nothing is removed.
        expect(await it.store.trips(accountOwner(7))).toHaveLength(1);
        expect(it.removing).toEqual([]);
    });

    it('removes everything held for the account it last confirmed when that account was deleted, and says so', async () => {
        const it = setup(true, [{ status: 401, body: { message: 'api.error.account_deleted' } }], 7);
        await it.store.putTrip(tripRecord('a', accountOwner(7)));
        await it.store.putTrip(tripRecord('b', accountOwner(8)));
        await it.store.putTrip(tripRecord('g', GUEST));
        const found = await it.discovery.discover();

        expect(found).toEqual({ kind: 'deleted', owner: GUEST });
        expect(it.page.state.hint).toBe(false);
        expect(it.page.state.remembered).toBeNull();
        expect(it.removing).toEqual([accountOwner(7)]);
        expect(await it.store.trips(accountOwner(7))).toEqual([]);
        expect(await it.store.trips(accountOwner(8))).toHaveLength(1);
        expect(await it.store.trips(GUEST)).toHaveLength(1);
    });

    it('removes nothing when the account that was deleted is not one this browser confirmed under the hint', async () => {
        // A walk of account 7 stays from a session long gone; the hint now belongs to someone nobody confirmed.
        const it = setup(true, [{ status: 401, body: { message: 'api.error.account_deleted' } }], null);
        await it.store.putTrip(tripRecord('a', accountOwner(7)));
        await it.store.putTrip(tripRecord('b', accountOwner(8)));

        expect(await it.discovery.discover()).toEqual({ kind: 'deleted', owner: GUEST });
        expect(await it.store.trips(accountOwner(7))).toHaveLength(1);
        expect(await it.store.trips(accountOwner(8))).toHaveLength(1);
        expect(it.removing).toEqual([]);
    });

    it('stops the walk of the deleted account before its data goes', async () => {
        const it = setup(true, [{ status: 401, body: { message: 'api.error.account_deleted' } }], 7);
        const order: string[] = [];
        const removeOwner = it.store.removeOwner.bind(it.store);
        it.store.removeOwner = async (owner) => (order.push('removed'), removeOwner(owner));
        const again = createDiscovery({
            hint: it.page.hint,
            clearHint: it.page.clearHint,
            remembered: it.page.remembered,
            api: { me: async () => ({ status: 401, body: { message: 'api.error.account_deleted' } }) },
            store: it.store,
            beforeRemove: async () => void order.push('discarded'),
        });
        await again.discover();
        expect(order).toEqual(['discarded', 'removed']);
    });

    it('is the account that was last confirmed when the network is down, and the hint stays', async () => {
        const it = setup(true, [{ status: 0 }], 7);
        expect(await it.discovery.discover()).toEqual({ kind: 'offline', owner: accountOwner(7), me: null });
        expect(it.page.state.hint).toBe(true);
        expect(it.page.state.remembered).toBe(7);
    });

    it('is a guest’s screen, with the hint kept, when nobody was ever confirmed under it (the next person on the browser)', async () => {
        for (const status of [0, 429, 500, 503]) {
            const it = setup(true, [{ status }]);
            expect(await it.discovery.discover()).toEqual({ kind: 'offline', owner: GUEST, me: null });
        }
    });
});

describe('an answer that was on its way while another tab logged out or in', () => {
    /** Another tab logs out and in as someone else while the request is out: the hint is set again, the id is nobody's yet. */
    function anotherTabChangesTheAccount(it: ReturnType<typeof setup>) {
        it.page.state.remembered = null;
        it.page.state.generation += 2;
    }

    it('is not trusted: the page stays unconfirmed, and no id is written for the person who is no longer there', async () => {
        let answer!: (reply: Reply) => void;
        const it = setup(true, [new Promise<Reply>((resolve) => (answer = resolve))], 7);

        const found = it.discovery.discover();
        anotherTabChangesTheAccount(it);
        answer({ status: 200, body: ME });

        // The answer is the old session's: not an account, and nothing is remembered from it.
        expect(await found).toEqual({ kind: 'offline', owner: GUEST, me: null });
        expect(it.page.state.remembered).toBeNull();
        expect(it.page.state.hint).toBe(true);
    });

    it('does not clear the hint on a 401 of the old session either, nor remove an account’s data on its deleted signal', async () => {
        for (const message of ['api.error.unauthenticated', 'api.error.account_deleted']) {
            let answer!: (reply: Reply) => void;
            const it = setup(true, [new Promise<Reply>((resolve) => (answer = resolve))], 7);
            await it.store.putTrip(tripRecord('a', accountOwner(7)));

            const found = it.discovery.discover();
            anotherTabChangesTheAccount(it);
            answer({ status: 401, body: { message } });

            expect(await found).toMatchObject({ kind: 'offline' });
            expect(it.page.state.hint).toBe(true);
            expect(it.removing).toEqual([]);
            expect(await it.store.trips(accountOwner(7))).toHaveLength(1);
        }
    });

    it('is trusted when nothing changed while it was on its way', async () => {
        const it = setup(true, [{ status: 200, body: ME }]);
        expect(await it.discovery.discover()).toMatchObject({ kind: 'account', owner: accountOwner(7) });
        expect(it.page.state.remembered).toBe(7);
    });

    it('is not given to `onLate` when it comes late and the account changed meanwhile', async () => {
        vi.useFakeTimers();
        let answer!: (reply: Reply) => void;
        const it = setup(true, [new Promise<Reply>((resolve) => (answer = resolve))]);

        void it.discovery.discover();
        await vi.advanceTimersByTimeAsync(5_000);
        anotherTabChangesTheAccount(it);
        answer({ status: 200, body: ME });
        await vi.advanceTimersByTimeAsync(0);

        expect(it.late).toEqual([]);
        expect(it.page.state.remembered).toBeNull();
    });
});

describe('a server that is slow to answer', () => {
    it('is waited for a few seconds, and then the page goes on unconfirmed: the remembered account’s walks, nothing sent', async () => {
        vi.useFakeTimers();
        const it = setup(true, [new Promise<Reply>(() => {})], 7);

        const found = it.discovery.discover();
        await vi.advanceTimersByTimeAsync(3_999);
        let done = false;
        void found.then(() => (done = true));
        await vi.advanceTimersByTimeAsync(0);
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(2);

        expect(await found).toEqual({ kind: 'offline', owner: accountOwner(7), me: null });
    });

    it('is a guest’s screen when nobody was confirmed: B does not see A’s walks while /me hangs', async () => {
        vi.useFakeTimers();
        const it = setup(true, [new Promise<Reply>(() => {})]);

        const found = it.discovery.discover();
        await vi.advanceTimersByTimeAsync(5_000);

        expect(await found).toEqual({ kind: 'offline', owner: GUEST, me: null });
    });

    it('gives the answer to `onLate` when it comes, and does not send a second request meanwhile', async () => {
        vi.useFakeTimers();
        let answer!: (reply: Reply) => void;
        const it = setup(true, [new Promise<Reply>((resolve) => (answer = resolve))]);

        const found = it.discovery.discover();
        await vi.advanceTimersByTimeAsync(5_000);
        await found;
        // The page asks again on its beat; the first request is still on its way, so nothing is doubled.
        expect(await it.discovery.discover()).toMatchObject({ kind: 'offline' });
        expect(it.asked()).toBe(1);

        answer({ status: 200, body: ME });
        await vi.advanceTimersByTimeAsync(0);

        expect(it.late).toEqual([{ kind: 'account', owner: accountOwner(7), me: ME }]);
        expect(it.page.state.remembered).toBe(7);
    });

    it('does not lose a deleted account’s signal that came late: the data goes, and onLate says so', async () => {
        vi.useFakeTimers();
        let answer!: (reply: Reply) => void;
        const it = setup(true, [new Promise<Reply>((resolve) => (answer = resolve))], 7);
        await it.store.putTrip(tripRecord('a', accountOwner(7)));

        void it.discovery.discover();
        await vi.advanceTimersByTimeAsync(5_000);
        answer({ status: 401, body: { message: 'api.error.account_deleted' } });
        await vi.advanceTimersByTimeAsync(0);

        expect(it.late).toEqual([{ kind: 'deleted', owner: GUEST }]);
        expect(await it.store.trips(accountOwner(7))).toEqual([]);
    });

    it('asks again once the slow request has failed, and is the account when the retry is answered', async () => {
        vi.useFakeTimers();
        let answer!: (reply: Reply) => void;
        const it = setup(true, [new Promise<Reply>((resolve) => (answer = resolve)), { status: 200, body: ME }]);

        void it.discovery.discover();
        await vi.advanceTimersByTimeAsync(5_000);
        answer({ status: 0 });
        await vi.advanceTimersByTimeAsync(0);

        expect(it.late).toEqual([]);
        expect(await it.discovery.discover()).toMatchObject({ kind: 'account' });
        expect(it.asked()).toBe(2);
    });
});

describe('an initial /me deletion reaching the DEV map after another tab signed out', () => {
    for (const change of [
        'plain refusal',
        'logout',
        'new viewer',
        'same viewer again',
        'forgotten id',
        'stale proof',
        'never confirmed',
    ]) {
        it('removes only the captured owner after a proven plain refusal: ' + change, async () => {
            const page = browser(true, change === 'never confirmed' ? null : 7);
            const store = memoryStore();
            await store.putTrip(tripRecord('a', accountOwner(7)));
            await store.putTrip(tripRecord('b', accountOwner(8)));
            let answer!: (reply: Reply) => void;
            const api = { me: () => new Promise<Reply>((resolve) => (answer = resolve)) };
            let expired: number | null = null;
            const discovery = createDiscovery({
                ...page,
                api,
                store,
                isExpiredGeneration: (generation: number) =>
                    !page.state.hint &&
                    page.state.remembered === null &&
                    expired === generation &&
                    page.state.generation === generation + 1,
            });
            const pending = discovery.discover();
            if (change !== 'logout') expired = change === 'stale proof' ? -1 : 0;
            page.clearHint();
            if (change === 'forgotten id') page.state.hint = true;
            if (change === 'new viewer' || change === 'same viewer again') {
                page.state.generation++;
                page.state.hint = true;
                page.state.remembered = change === 'new viewer' ? 8 : 7;
            }
            const before = { ...page.state };
            answer({ status: 401, body: { message: 'api.error.account_deleted' } });
            expect((await pending).kind).toBe(change === 'plain refusal' ? 'deleted' : 'offline');
            expect(await store.trips(accountOwner(7))).toHaveLength(change === 'plain refusal' ? 0 : 1);
            expect(await store.trips(accountOwner(8))).toHaveLength(1);
            expect(page.state).toEqual(before);
        });
    }
});

it('retries removing the confirmed deleted owner when device storage recovers, without another server refusal', async () => {
    const { store, discovery, asked } = setup(
        true,
        [{ status: 401, body: { message: 'api.error.account_deleted' } }],
        7,
    );
    await store.putTrip(tripRecord('mine', accountOwner(7)));
    vi.spyOn(store, 'removeOwner').mockRejectedValueOnce(new Error('busy'));
    await discovery.discover();
    expect((await discovery.discover()).kind).toBe('deleted');
    expect(await store.trips(accountOwner(7))).toEqual([]);
    expect(asked()).toBe(1);
});

it.each([{}, { user: {} }, { user: { id: 0 } }, { user: { id: 7 } }])(
    'ignores a truncated discovery response %j',
    async (body) => {
        const h = setup(true, [{ status: 200, body }], 8);
        expect(await h.discovery.discover()).toEqual({ kind: 'offline', owner: accountOwner(8), me: null });
        expect(h.page.state.remembered).toBe(8);
    },
);
