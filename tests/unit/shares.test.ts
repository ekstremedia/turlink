// The share sheet's state (`trips/shares.ts`): the links of one trip as the server lists them, a new link made with what the form
// says, a link withdrawn, and what each refusal comes to. Every request is the contract's (`docs/app-api.md`, "Sharing"); the
// defaults of the form are the account's own settings, with the contract's numbers when they cannot be read.
import { describe, expect, it, vi } from 'vite-plus/test';
import type { Reply } from '../../resources/js/record/sync';
import {
    createShares,
    EXPIRY_CHOICES,
    HIDE_CHOICES,
    parseShares,
    type ShareApi,
} from '../../resources/js/trips/shares';

const link = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    kind: 'link',
    code: `Code${id}`.padEnd(22, 'x'),
    url: `https://turlink.no/t/Code${id}`.padEnd(40, 'x'),
    hide_ends_m: 200,
    gpx: false,
    created_at: '2026-12-18T09:00:00.000Z',
    expires_at: '2027-01-17T09:00:00.000Z',
    ...extra,
});

const friend = {
    id: 'f1',
    kind: 'friend',
    hide_ends_m: 500,
    gpx: true,
    created_at: '2026-12-18T09:00:00.000Z',
    friend: { id: 12, name: 'Ola Nordmann', username: 'olanordmann' },
};
const everyone = { id: 'f2', kind: 'all_friends', hide_ends_m: 0, gpx: false, created_at: '2026-12-18T09:00:00.000Z' };

const me = {
    status: 200,
    body: { settings: { share_hide_ends_m: 500, share_gpx: true, share_link_days: 7 } },
};

/** An api whose answers the test decides; each call is recorded. */
function fakeApi(over: Partial<ShareApi> = {}) {
    const listShares =
        over.shares ?? vi.fn(async () => ({ status: 200, body: { shares: [link('a'), friend, everyone] } }));
    const makeShare = over.makeShare ?? vi.fn(async () => ({ status: 201, body: { shares: [link('b')] } }));
    const withdrawShare = over.withdrawShare ?? vi.fn(async () => ({ status: 204 }));
    const readMe = over.me ?? vi.fn(async () => me);
    const changeShare = over.changeShare ?? vi.fn(async () => ({ status: 404 }));
    const readFriends = over.friends ?? vi.fn(async () => ({ status: 200, body: { friendships: [] } }));
    const api: ShareApi = {
        shares: listShares,
        makeShare,
        changeShare,
        withdrawShare,
        me: readMe,
        friends: readFriends,
    };
    return { api, listShares, makeShare, changeShare, withdrawShare, readMe, readFriends };
}

describe('parseShares', () => {
    it('reads a link with its code, its address and its expiry, a friend share with the friend, and one for every friend', () => {
        const shares = parseShares({ shares: [link('a'), friend, everyone] });

        expect(shares).toHaveLength(3);
        expect(shares[0]).toMatchObject({
            id: 'a',
            kind: 'link',
            hideEndsM: 200,
            gpx: false,
            expiresAt: '2027-01-17T09:00:00.000Z',
        });
        expect(shares[0]!.url).toContain('https://turlink.no/t/');
        expect(shares[1]).toMatchObject({ kind: 'friend', friend: { name: 'Ola Nordmann', username: 'olanordmann' } });
        expect(shares[2]).toMatchObject({ kind: 'all_friends', hideEndsM: 0 });
    });

    it('reads a link that never expires as one with no expiry', () => {
        const { expires_at: _gone, ...never } = link('a');
        expect(parseShares({ shares: [never] })[0]!.expiresAt).toBeNull();
    });

    it.each([
        ['nothing', null],
        ['no list', {}],
        ['a list that is not one', { shares: 'x' }],
    ])('is an empty list for %s', (_what, body) => {
        expect(parseShares(body)).toEqual([]);
    });

    it('leaves out a share it cannot use, and a link with no address to give', () => {
        const { url: _url, ...noUrl } = link('c');
        const shares = parseShares({
            shares: [
                { kind: 'link' },
                { ...link('d'), hide_ends_m: 'x' },
                { ...link('e'), kind: 'other' },
                noUrl,
                link('f'),
            ],
        });

        expect(shares.map((share) => share.id)).toEqual(['f']);
    });
});

describe('the choices of the form', () => {
    it("are the contract's: 0, 200, 500 and 1000 metres hidden, and a day to a year or never", () => {
        expect(HIDE_CHOICES).toEqual([0, 200, 500, 1000]);
        expect(EXPIRY_CHOICES).toEqual([1, 7, 30, 90, 365, null]);
    });
});

describe('load', () => {
    it('a fresh picker read supersedes a stalled one and recovers verified account defaults', async () => {
        let release!: (reply: Reply) => void;
        const list = vi.fn(async (): Promise<Reply> => ({ status: 200, body: { shares: [friend] } }));
        list.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
        const { api } = fakeApi({ shares: list });
        const shares = createShares({ api, uuid: 'u1' });
        const stale = shares.load();
        await shares.load(true);
        expect(shares.state.status).toBe('ready');
        release({ status: 200, body: { shares: [] } });
        await stale;
        expect(shares.state.friends).toHaveLength(1);
        expect(shares.state.defaults).toEqual({ hideEndsM: 500, gpx: true, days: 7 });
    });
    it('rechecks account defaults after a failed opening', async () => {
        const { api, readMe } = fakeApi({
            shares: vi
                .fn()
                .mockResolvedValueOnce({ status: 500 })
                .mockResolvedValue({ status: 200, body: { shares: [] } }),
        });
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();
        await shares.load(true);
        expect(readMe).toHaveBeenCalledTimes(2);
        expect(shares.state.defaults).toEqual({ hideEndsM: 500, gpx: true, days: 7 });
    });

    it('checks the picker again after a write overtakes a passive read', async () => {
        let release!: (reply: Reply) => void;
        const list = vi.fn(async (): Promise<Reply> => ({ status: 200, body: { shares: [friend] } }));
        const { api } = fakeApi({ shares: list });
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();
        list.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
        const pending = shares.load(true);
        await shares.make({ hideEndsM: 500, gpx: false, days: 7 });
        release({ status: 200, body: { shares: [] } });
        await pending;
        expect(list).toHaveBeenCalledTimes(3);
        expect(shares.state.friends).toHaveLength(1);
    });
    it("lists the trip's shares, links first and the newest first, and takes the form's defaults from the account", async () => {
        const { api, listShares } = fakeApi();
        const shares = createShares({ api, uuid: 'u1' });
        expect(shares.state.status).toBe('idle');

        const loading = shares.load();
        expect(shares.state.status).toBe('loading');
        await loading;

        expect(listShares).toHaveBeenCalledWith('u1');
        expect(shares.state.status).toBe('ready');
        expect(shares.state.links.map((share) => share.id)).toEqual(['a']);
        expect(shares.state.friends.map((share) => share.kind)).toEqual(['friend', 'all_friends']);
        expect(shares.state.defaults).toEqual({ hideEndsM: 500, gpx: true, days: 7 });
    });

    it('takes a link that never expires as a default of "never"', async () => {
        const { api } = fakeApi({
            me: vi.fn(async () => ({ status: 200, body: { settings: { share_hide_ends_m: 0, share_gpx: false } } })),
        });
        const shares = createShares({ api, uuid: 'u1' });

        await shares.load();

        expect(shares.state.defaults).toEqual({ hideEndsM: 0, gpx: false, days: null });
    });

    it.each([
        {},
        { share_hide_ends_m: 0, share_gpx: 'true' },
        { share_hide_ends_m: 0, share_gpx: true, share_link_days: 366 },
        { share_hide_ends_m: 0.5, share_gpx: true },
    ])('keeps verified defaults through malformed recovery settings %j', async (settings) => {
        const { api } = fakeApi({
            me: vi.fn().mockResolvedValueOnce(me).mockResolvedValue({ status: 200, body: { settings } }),
            makeShare: async () => ({ status: 0 }),
        });
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();
        await shares.make(shares.state.defaults);
        expect(shares.state.defaults).toEqual({ hideEndsM: 500, gpx: true, days: 7 });
    });

    it("falls back to the contract's defaults when the account cannot be read, and still lists", async () => {
        const { api } = fakeApi({ me: vi.fn(async () => ({ status: 500 })) });
        const shares = createShares({ api, uuid: 'u1' });

        await shares.load();

        expect(shares.state.status).toBe('ready');
        expect(shares.state.defaults).toEqual({ hideEndsM: 200, gpx: false, days: 30 });
    });

    it('says failed when the list cannot be read, and tries again when asked to', async () => {
        const { api } = fakeApi({
            shares: vi
                .fn()
                .mockResolvedValueOnce({ status: 0 })
                .mockResolvedValueOnce({ status: 200, body: { shares: [link('a')] } }),
        });
        const shares = createShares({ api, uuid: 'u1' });

        await shares.load();
        expect(shares.state.status).toBe('failed');
        await shares.load();

        expect(shares.state.status).toBe('ready');
        expect(shares.state.links).toHaveLength(1);
    });
});

describe('make', () => {
    it('asks for a link with exactly what the form says, and shows it first', async () => {
        const { api, makeShare } = fakeApi();
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();

        const made = await shares.make({ hideEndsM: 1000, gpx: true, days: 90 });

        expect(makeShare).toHaveBeenCalledWith('u1', {
            kind: 'link',
            hide_ends_m: 1000,
            gpx: true,
            expires_in_days: 90,
        });
        expect(made?.id).toBe('b');
        expect(shares.state.links.map((share) => share.id)).toEqual(['b', 'a']);
        expect(shares.state.notice).toBe('made');
        expect(shares.state.working).toBe(false);
    });

    it('asks for no expiry as null, which the contract reads as never', async () => {
        const { api, makeShare } = fakeApi();
        const shares = createShares({ api, uuid: 'u1' });

        await shares.make({ hideEndsM: 0, gpx: false, days: null });

        expect(makeShare).toHaveBeenCalledWith('u1', {
            kind: 'link',
            hide_ends_m: 0,
            gpx: false,
            expires_in_days: null,
        });
    });

    it('makes one link at a time: a second press while one is on its way asks for nothing', async () => {
        let answer: (reply: Reply) => void = () => {};
        const makeShare = vi.fn(() => new Promise<Reply>((resolve) => (answer = resolve)));
        const { api } = fakeApi({ makeShare });
        const shares = createShares({ api, uuid: 'u1' });

        const first = shares.make({ hideEndsM: 200, gpx: false, days: 30 });
        expect(shares.state.working).toBe(true);
        expect(await shares.make({ hideEndsM: 200, gpx: false, days: 30 })).toBeNull();
        answer({ status: 201, body: { shares: [link('b')] } });
        await first;

        expect(makeShare).toHaveBeenCalledTimes(1);
    });

    it.each([
        [
            'a trip that is still being recorded',
            { status: 422, body: { message: 'api.error.trip_running' } },
            'running',
        ],
        ['too many in a minute', { status: 429, body: {} }, 'too_many'],
        ['a server that fails', { status: 500 }, 'uncertain'],
        ['a network that fails', { status: 0 }, 'uncertain'],
        ['an answer that holds no link', { status: 201, body: { shares: [] } }, 'uncertain'],
    ])('says what %s comes to, and shows no new link', async (_what, reply, notice) => {
        const { api } = fakeApi({ makeShare: vi.fn(async () => reply) });
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();

        const made = await shares.make({ hideEndsM: 200, gpx: false, days: 30 });

        expect(made).toBeNull();
        expect(shares.state.notice).toBe(notice);
        expect(shares.state.links.map((share) => share.id)).toEqual(['a']);
        expect(shares.state.working).toBe(false);
    });
});

describe('withdraw', () => {
    it('withdraws the link and takes it off the list at once', async () => {
        const { api, withdrawShare } = fakeApi();
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();

        await shares.withdraw('a');

        expect(withdrawShare).toHaveBeenCalledWith('u1', 'a');
        expect(shares.state.links).toEqual([]);
        expect(shares.state.notice).toBe('withdrawn');
    });

    it('takes a link that is already gone off the list too: a 404 is a success', async () => {
        const { api, readFriends } = fakeApi({
            withdrawShare: vi.fn(async () => ({ status: 404 })),
            shares: vi
                .fn()
                .mockResolvedValueOnce({ status: 200, body: { shares: [link('a')] } })
                .mockResolvedValue({ status: 200, body: { shares: [] } }),
        });
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();

        await shares.withdraw('a');

        expect(readFriends).toHaveBeenCalledTimes(2);
        expect(shares.state.links).toEqual([]);
    });

    it('keeps the link on the list, and says so, when the withdrawal did not go through: it may still work', async () => {
        const { api } = fakeApi({ withdrawShare: vi.fn(async () => ({ status: 0 })) });
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();

        await shares.withdraw('a');

        expect(shares.state.links.map((share) => share.id)).toEqual(['a']);
        expect(shares.state.notice).toBe('uncertain');
    });

    it('says a refused withdrawal of a link was not a withdrawal, not that a link could not be made', async () => {
        const { api } = fakeApi({ withdrawShare: vi.fn(async () => ({ status: 403 })) });
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();

        await shares.withdraw('a');

        expect(shares.state.links.map((share) => share.id)).toEqual(['a']);
        expect(shares.state.notice).toBe('not_withdrawn');
    });

    it("says in the friends' words that a friend's share was withdrawn, and that it was not, and keeps the link's words for a link", async () => {
        const { api } = fakeApi();
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();
        await shares.withdraw('f1');
        expect(shares.state.notice).toBe('friend_withdrawn');
        await shares.withdraw('a');
        expect(shares.state.notice).toBe('withdrawn');

        const broken = fakeApi({ withdrawShare: vi.fn(async () => ({ status: 500 })) });
        const second = createShares({ api: broken.api, uuid: 'u1' });
        await second.load();
        await second.withdraw('f2');
        expect(second.state.notice).toBe('uncertain');
        expect(second.state.friends.map((share) => share.id)).toEqual(['f1', 'f2']);
        await second.withdraw('a');
        expect(second.state.notice).toBe('uncertain');
    });

    it("withdraws a friend's share, and the one for every friend, like a link, and asks nothing for a share it does not hold", async () => {
        const { api, withdrawShare } = fakeApi();
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();

        await shares.withdraw('f1');
        await shares.withdraw('nobody');

        expect(withdrawShare).toHaveBeenCalledTimes(1);
        expect(withdrawShare).toHaveBeenCalledWith('u1', 'f1');
        expect(shares.state.friends.map((share) => share.id)).toEqual(['f2']);
        expect(shares.state.links).toHaveLength(1);
    });
});

/** `GET friends` as the server answers: two accepted friendships and a request. */
const friendList = {
    status: 200,
    body: {
        friendships: [
            {
                id: 12,
                state: 'accepted',
                direction: 'outgoing',
                user: { name: 'Ola Nordmann', username: 'olanordmann' },
            },
            { id: 15, state: 'accepted', direction: 'incoming', user: { name: 'Kari', username: 'kari' } },
            { id: 16, state: 'pending', direction: 'incoming', user: { name: 'Pia', username: 'pia' } },
        ],
    },
};

describe('the friends to choose from', () => {
    it('are the accepted friendships, and not a request that was not answered', async () => {
        const { api } = fakeApi({ friends: vi.fn(async () => friendList) });
        const shares = createShares({ api, uuid: 'u1' });

        await shares.load();

        expect(shares.state.candidates?.map((one) => one.id)).toEqual([12, 15]);
    });

    it('are none (and not "unknown") for an account with no friend, and unknown when they cannot be read, with the sheet still ready', async () => {
        const none = fakeApi();
        const noneShares = createShares({ api: none.api, uuid: 'u1' });
        await noneShares.load();
        expect(noneShares.state.candidates).toEqual([]);

        const broken = fakeApi({ friends: vi.fn(async () => ({ status: 500 })) });
        const brokenShares = createShares({ api: broken.api, uuid: 'u1' });
        await brokenShares.load();
        expect(brokenShares.state.status).toBe('ready');
        expect(brokenShares.state.candidates).toBeNull();
    });
});

describe('makeForFriends', () => {
    it("asks for one share for chosen friendships, with the form's two settings, and lists what was made first", async () => {
        const made = { ...friend, id: 'n1', friend: { id: 15, name: 'Kari', username: 'kari' } };
        const { api, makeShare } = fakeApi({
            makeShare: vi.fn(async () => ({ status: 201, body: { shares: [made] } })),
        });
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();

        const done = await shares.makeForFriends({ who: 'chosen', friends: [15, 12], hideEndsM: 500, gpx: true });

        expect(done).toBe(true);
        expect(makeShare).toHaveBeenCalledWith('u1', {
            kind: 'friend',
            expected_grants: 'f1:500:true',
            friends: [15, 12],
            hide_ends_m: 500,
            gpx: true,
        });
        expect(shares.state.friends.map((share) => share.id)).toEqual(['n1', 'f1', 'f2']);
        expect(shares.state.notice).toBe('friends_made');
        expect(shares.state.working).toBe(false);
    });

    it('asks for every friend with no friendship ids at all', async () => {
        const { api, makeShare } = fakeApi({
            makeShare: vi.fn(async () => ({ status: 201, body: { shares: [{ ...everyone, id: 'f2', gpx: true }] } })),
        });
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();

        await shares.makeForFriends({ who: 'every', friends: [12], hideEndsM: 0, gpx: true });

        expect(makeShare).toHaveBeenCalledWith('u1', {
            kind: 'all_friends',
            expected_grants: 'f2:0:false',
            hide_ends_m: 0,
            gpx: true,
        });
        // The share for every friend is one per trip: the answer replaced it where it stood.
        expect(shares.state.friends.map((share) => share.id)).toEqual(['f1', 'f2']);
        expect(shares.state.friends[1]!.gpx).toBe(true);
    });

    it.each([
        [
            'a friend who is none any more',
            {
                status: 422,
                body: { message: 'api.error.not_friends', errors: { 'friends.0': ['api.error.not_friends'] } },
            },
            'not_friends',
        ],
        ['a trip still being recorded', { status: 422, body: { message: 'api.error.trip_running' } }, 'running'],
        ['too many in a minute', { status: 429 }, 'too_many'],
        ['a server that fails', { status: 500 }, 'uncertain'],
        ['an answer with no share in it', { status: 201, body: { shares: [] } }, 'uncertain'],
    ])('says what %s comes to, and changes nothing', async (_what, reply, notice) => {
        const { api } = fakeApi({ makeShare: vi.fn(async () => reply) });
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();

        const done = await shares.makeForFriends({ who: 'chosen', friends: [12], hideEndsM: 200, gpx: false });

        expect(done).toBe(false);
        expect(shares.state.notice).toBe(notice);
        expect(shares.state.friends.map((share) => share.id)).toEqual(['f1', 'f2']);
    });
});

describe('change', () => {
    it("patches a share's hidden ends and GPX, and shows the answer in the row where it stands", async () => {
        const { api, changeShare } = fakeApi({
            changeShare: vi.fn(async () => ({
                status: 200,
                body: { share: { ...friend, hide_ends_m: 0, gpx: false } },
            })),
        });
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();

        const done = await shares.change('f1', { hideEndsM: 0, gpx: false });

        expect(done).toBe(true);
        expect(changeShare).toHaveBeenCalledWith('u1', 'f1', {
            hide_ends_m: 0,
            gpx: false,
            expected_hide_ends_m: 500,
            expected_gpx: true,
        });
        expect(shares.state.friends.map((share) => [share.id, share.hideEndsM, share.gpx])).toEqual([
            ['f1', 0, false],
            ['f2', 0, false],
        ]);
        expect(shares.state.notice).toBe('changed');
    });

    it('leaves the share as it was, and says so, when the change is refused', async () => {
        const { api } = fakeApi({ changeShare: vi.fn(async () => ({ status: 404 })) });
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();

        expect(await shares.change('f1', { hideEndsM: 0, gpx: false })).toBe(false);

        expect(shares.state.friends[0]).toMatchObject({ id: 'f1', hideEndsM: 500, gpx: true });
        expect(shares.state.notice).toBe('friend_not_changed');
    });
});

describe('reset', () => {
    it('forgets what it holds and the notice, so a sheet opened for another trip starts clean', async () => {
        const { api } = fakeApi();
        const shares = createShares({ api, uuid: 'u1' });
        await shares.load();
        await shares.withdraw('a');

        shares.reset();

        expect(shares.state).toMatchObject({ status: 'idle', links: [], friends: [], notice: null });
    });
});
