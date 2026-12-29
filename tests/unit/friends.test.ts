// The friends page's state (`trips/friends.ts`): the two lists, asking by username, accepting, ending (declining, cancelling, removing),
// blocking and unblocking. Every request is the contract's (`docs/app-api.md`, "Friends and blocks"). What matters most is what the
// model must NOT do: it never tells the reasons of the one refusal apart, because the server does not and the page must not.
import { describe, expect, it, vi } from 'vite-plus/test';
import type { Reply } from '../../resources/js/record/sync';
import { acceptedFriends } from '../../resources/js/trips/friend-list';
import {
    createFriends,
    parseBlocks,
    parseFriendships,
    type Blocked,
    type Friendship,
    type FriendsApi,
} from '../../resources/js/trips/friends';

const wire = (id: number, username: string, state = 'accepted', direction = 'outgoing') => ({
    id,
    state,
    direction,
    user: { name: username.toUpperCase(), username },
    created_at: '2026-12-18T09:00:00.000Z',
});
const row = (
    id: number,
    username: string,
    state: Friendship['state'] = 'accepted',
    direction: Friendship['direction'] = 'outgoing',
): Friendship => ({
    id,
    state,
    direction,
    name: username.toUpperCase(),
    username,
});

/** The one refusal, as `POST friends` and `POST blocks` answer it for every name that cannot be asked. */
const unavailable: Reply = {
    status: 422,
    body: { message: 'api.error.friend_unavailable', errors: { username: ['api.error.friend_unavailable'] } },
};

function fakeApi(over: Partial<FriendsApi> = {}) {
    const calls = {
        ask: vi.fn(async (_name: string): Promise<Reply> => ({
            status: 201,
            body: { friendship: wire(30, 'nina', 'pending') },
        })),
        accept: vi.fn(async (_row: Friendship): Promise<Reply> => ({
            status: 200,
            body: { friendship: wire(21, 'petra') },
        })),
        end: vi.fn(async (_row: Friendship): Promise<Reply> => ({ status: 204 })),
        block: vi.fn(async (_row: Friendship): Promise<Reply> => ({
            status: 201,
            body: { block: { id: 5, user: { name: 'PETRA', username: 'petra' } } },
        })),
        unblock: vi.fn(async (_row: Blocked): Promise<Reply> => ({ status: 204 })),
    };
    const api: FriendsApi = {
        friends: over.friends ?? (async () => ({ status: 200, body: { friendships: [] } })),
        blocks: over.blocks ?? (async () => ({ status: 200, body: { blocks: [] } })),
        ask: over.ask ?? calls.ask,
        accept: over.accept ?? calls.accept,
        endFriendship: over.endFriendship ?? calls.end,
        block: over.block ?? calls.block,
        unblock: over.unblock ?? calls.unblock,
    };
    return { api, calls };
}

function page(over: Partial<FriendsApi> = {}, friendships: Friendship[] = [], blocks: Blocked[] = []) {
    const { api, calls } = fakeApi(over);
    return { friends: createFriends({ api, friendships, blocks }), calls };
}

describe('reading the lists', () => {
    it('reads a friendship with its name, username and who asked, and leaves out what it cannot use', () => {
        const list = parseFriendships([
            wire(1, 'ola', 'accepted', 'incoming'),
            { id: 'x', state: 'accepted', direction: 'incoming', user: { name: 'A', username: 'a' } },
            { ...wire(2, 'kari'), state: 'maybe' },
            { ...wire(3, 'pia'), direction: 'sideways' },
            { id: 4, state: 'pending', direction: 'incoming' },
            null,
        ]);

        expect(list).toEqual([{ id: 1, state: 'accepted', direction: 'incoming', name: 'OLA', username: 'ola' }]);
        expect(parseFriendships('nope')).toEqual([]);
    });

    it('reads a block, and leaves out one with no username', () => {
        expect(
            parseBlocks([{ id: 3, user: { name: 'Bjørn', username: 'bjorn' } }, { id: 4, user: { name: 'x' } }, 7]),
        ).toEqual([{ id: 3, name: 'Bjørn', username: 'bjorn' }]);
        expect(parseBlocks(undefined)).toEqual([]);
    });

    it('gives the accepted friends of an answer, and nothing for an answer that is not one', () => {
        const reply: Reply = {
            status: 200,
            body: { friendships: [wire(1, 'ola'), wire(2, 'kari', 'pending', 'incoming')] },
        };

        expect(acceptedFriends(reply)?.map((friend) => friend.id)).toEqual([1]);
        expect(acceptedFriends({ status: 500 })).toBeNull();
        expect(acceptedFriends({ status: 200, body: {} })).toBeNull();
    });
});

describe('asking by username', () => {
    it('sends the name and shows a request that was made, first in the list, with what was done', async () => {
        const { friends, calls } = page({}, [row(1, 'ola')]);

        const outcome = await friends.ask('nina');

        expect(outcome).toBe('done');
        expect(calls.ask).toHaveBeenCalledWith('nina');
        expect(friends.state.friendships.map((one) => one.id)).toEqual([30, 1]);
        expect(friends.state.notice).toEqual({ kind: 'request_sent', id: 30, name: 'NINA' });
        expect(friends.state.error).toBeNull();
        expect(friends.state.working).toBe(false);
    });

    it('says they are friends now when asking was answering a request that had come (201, accepted)', async () => {
        const { friends } = page(
            { ask: async () => ({ status: 201, body: { friendship: wire(21, 'petra', 'accepted', 'incoming') } }) },
            [row(21, 'petra', 'pending', 'incoming')],
        );

        await friends.ask('petra');

        expect(friends.state.notice).toEqual({ kind: 'now_friends', name: 'PETRA' });
        // One friendship, not two: the request that was there is the friendship now.
        expect(friends.state.friendships.map((one) => [one.id, one.state])).toEqual([[21, 'accepted']]);
    });

    it.each([
        ['a friend already', wire(1, 'ola'), 'already'],
        ['a request already made', wire(2, 'pia', 'pending'), 'request_sent'],
    ])('is a 200 for %s: the friendship that exists is shown, nothing is doubled', async (_what, friendship, kind) => {
        const { friends } = page({ ask: async () => ({ status: 200, body: { friendship } }) }, [
            row(friendship.id, friendship.user.username),
        ]);

        expect(await friends.ask(friendship.user.username)).toBe('done');

        expect(friends.state.friendships).toHaveLength(1);
        expect(friends.state.notice).toMatchObject({ kind });
    });

    it('shows the one refusal as its key, adds nothing, and says nothing of why', async () => {
        const { friends } = page({ ask: async () => unavailable }, [row(1, 'ola')]);

        const outcome = await friends.ask('nobody_here');

        expect(outcome).toBe('refused');
        expect(friends.state.error).toBe('api.error.friend_unavailable');
        expect(friends.state.notice).toBeNull();
        expect(friends.state.friendships.map((one) => one.id)).toEqual([1]);
    });

    it('is the same state for each of the five reasons the server refuses with the one answer (unknown, own, blocked us, blocked by us, not accepting)', async () => {
        // The contract: all five answer the same `422` (`docs/app-api.md`, "A friendship"; `tests/friends.rs` pins that the server's
        // bodies are equal). Each case here is the page's own situation for that reason, with its own reply object: the name asked, and
        // what the page already holds (a block of that name, a friend of that name, nothing). A model that read any of it to say more
        // than the one key would end in a different state for one of them. The lists are not compared: they are the situations.
        const cases: Array<{ reason: string; name: string; friendships: Friendship[]; blocks: Blocked[] }> = [
            { reason: 'unknown', name: 'nobody_here', friendships: [], blocks: [] },
            { reason: 'own', name: 'mari', friendships: [row(1, 'ola')], blocks: [] },
            // The other account blocked us: nothing on our page says so, which is the point.
            { reason: 'blocked us', name: 'berit', friendships: [], blocks: [] },
            // We blocked them: the name is in our own list of blocks.
            {
                reason: 'blocked by us',
                name: 'bjorn',
                friendships: [],
                blocks: [{ id: 3, name: 'Bjørn', username: 'bjorn' }],
            },
            {
                reason: 'not accepting',
                name: 'closed',
                friendships: [row(2, 'kari', 'pending', 'incoming')],
                blocks: [],
            },
        ];
        const ended: Array<{ outcome: string; error: string | null; notice: unknown; working: boolean }> = [];
        for (const { name, friendships, blocks } of cases) {
            const reply: Reply = {
                status: 422,
                body: JSON.parse(
                    JSON.stringify({
                        message: 'api.error.friend_unavailable',
                        errors: { username: ['api.error.friend_unavailable'] },
                    }),
                ),
            };
            const { friends } = page({ ask: async () => reply }, friendships, blocks);
            const outcome = await friends.ask(name);
            const { error, notice, working } = friends.state;
            ended.push({ outcome, error, notice, working });
            expect(friends.state.friendships, name).toEqual(friendships);
            expect(friends.state.blocks, name).toEqual(blocks);
        }

        expect(ended[0]).toEqual({
            outcome: 'refused',
            error: 'api.error.friend_unavailable',
            notice: null,
            working: false,
        });
        for (const one of ended) expect(one).toEqual(ended[0]);
    });

    it('is a 200 with the friendship, and no refusal, for a name that is a friend already (the sixth case, which is no refusal)', async () => {
        const { friends } = page({ ask: async () => ({ status: 200, body: { friendship: wire(1, 'ola') } }) }, [
            row(1, 'ola'),
        ]);

        expect(await friends.ask('ola')).toBe('done');

        expect(friends.state.error).toBeNull();
        expect(friends.state.notice).toEqual({ kind: 'already', name: 'OLA' });
    });

    it.each([
        [
            'the username shape',
            {
                status: 422,
                body: {
                    message: 'account.error.username_format',
                    errors: { username: ['account.error.username_format'] },
                },
            },
            'account.error.username_format',
        ],
        ['the hourly count', { status: 429, body: { message: 'account.error.throttled' } }, 'account.error.throttled'],
    ])('shows the key of %s', async (_what, reply, key) => {
        const { friends } = page({ ask: async () => reply });

        expect(await friends.ask('x')).toBe('refused');

        expect(friends.state.error).toBe(key);
    });

    it('sends the person to sign in on a 401, and says "failed" for anything else that is wrong', async () => {
        const out = page({ ask: async () => ({ status: 401, body: { message: 'api.error.unauthenticated' } }) });
        expect(await out.friends.ask('x')).toBe('signed-out');

        for (const reply of [{ status: 500 }, { status: 0 }, { status: 422 }, { status: 201, body: {} }] as Reply[]) {
            const { friends } = page({ ask: async () => reply });
            expect(await friends.ask('x')).toBe('failed');
            expect(friends.state.notice).toEqual({ kind: 'uncertain' });
            expect(friends.state.error).toBeNull();
        }
    });

    it('clears the last refusal and notice when the next request goes out, and makes one request at a time', async () => {
        let answer: (reply: Reply) => void = () => {};
        const ask = vi.fn(() => new Promise<Reply>((resolve) => (answer = resolve)));
        const { friends } = page({ ask });
        friends.state.error = 'api.error.friend_unavailable';

        const first = friends.ask('nina');
        expect(friends.state.error).toBeNull();
        expect(friends.state.working).toBe(true);
        expect(await friends.ask('other')).toBe('busy');
        answer({ status: 201, body: { friendship: wire(30, 'nina', 'pending') } });
        await first;

        expect(ask).toHaveBeenCalledTimes(1);
        expect(friends.state.working).toBe(false);
    });
});

describe('accepting', () => {
    it('makes the request a friendship in place and says so', async () => {
        const { friends, calls } = page({}, [row(21, 'petra', 'pending', 'incoming'), row(1, 'ola')]);

        expect(await friends.accept(friends.state.friendships[0]!)).toBe('done');

        expect(calls.accept).toHaveBeenCalledWith(row(21, 'petra', 'pending', 'incoming'));
        expect(friends.state.friendships.map((one) => [one.id, one.state])).toEqual([
            [21, 'accepted'],
            [1, 'accepted'],
        ]);
        expect(friends.state.notice).toEqual({ kind: 'now_friends', name: 'PETRA' });
    });

    it('drops a request that is gone (a 404), and says it failed', async () => {
        const { friends } = page({ accept: async () => ({ status: 404 }) }, [row(21, 'petra', 'pending', 'incoming')]);

        expect(await friends.accept(friends.state.friendships[0]!)).toBe('failed');

        expect(friends.state.friendships).toEqual([]);
        expect(friends.state.notice).toEqual({ kind: 'uncertain' });
    });
});

describe('ending a friendship', () => {
    it('refreshes a stale Cancel after the recipient accepted and never retries it as Remove', async () => {
        const pending = row(22, 'pelle', 'pending');
        const endFriendship = vi.fn(async () => ({ status: 412 }));
        const { friends } = page(
            {
                endFriendship,
                friends: async () => ({
                    status: 200,
                    body: { friendships: [wire(22, 'pelle')] },
                }),
            },
            [pending],
        );

        await friends.end(pending);

        expect(endFriendship).toHaveBeenCalledExactlyOnceWith(pending);
        expect(friends.state.friendships).toEqual([row(22, 'pelle')]);
        expect(friends.state.notice).toEqual({ kind: 'changed' });
    });

    it.each([
        ['declines a request that came', row(21, 'petra', 'pending', 'incoming'), 'declined'],
        ['cancels a request that was made', row(22, 'pelle', 'pending', 'outgoing'), 'cancelled'],
        ['removes a friend', row(1, 'ola'), 'removed'],
    ])('%s with the one verb, and the row goes', async (_what, friendship, kind) => {
        const { friends, calls } = page({}, [friendship, row(9, 'rest')]);

        expect(await friends.end(friendship)).toBe('done');

        expect(calls.end).toHaveBeenCalledWith(friendship);
        expect(friends.state.friendships.map((one) => one.id)).toEqual([9]);
        expect(friends.state.notice).toEqual({ kind, name: friendship.name });
    });

    it('reconciles a missing row and locks writes when the subsequent read fails', async () => {
        const gone = page({ endFriendship: async () => ({ status: 404 }) }, [row(1, 'ola')]);
        expect(await gone.friends.end(row(1, 'ola'))).toBe('failed');
        expect(gone.friends.state.friendships).toEqual([]);

        const down = page({ friends: async () => ({ status: 0 }), endFriendship: async () => ({ status: 0 }) }, [
            row(1, 'ola'),
        ]);
        expect(await down.friends.end(row(1, 'ola'))).toBe('failed');
        expect(down.friends.state.friendships).toHaveLength(1);
        expect(down.friends.state.needsRefresh).toBe(true);
        expect(await down.friends.ask('other')).toBe('busy');
    });
});

describe('blocking', () => {
    it('reads the renamed account after a stale block and never blocks the new holder of the old username', async () => {
        const block = vi.fn(async () => ({ status: 412 }));
        const { friends } = page(
            { block, friends: async () => ({ status: 200, body: { friendships: [wire(1, 'renamed')] } }) },
            [row(1, 'petra')],
        );
        await friends.block(row(1, 'petra'));
        expect(block).toHaveBeenCalledExactlyOnceWith(row(1, 'petra'));
        expect(friends.state.friendships).toEqual([row(1, 'renamed')]);
        expect(friends.state.blocks).toEqual([]);
    });

    it("blocks the row's username, and takes every friendship and request with that account off the page, as the server ended them", async () => {
        const { friends, calls } = page({}, [row(1, 'petra'), row(2, 'ola')]);

        expect(await friends.block(friends.state.friendships[0]!)).toBe('done');

        expect(calls.block).toHaveBeenCalledWith(row(1, 'petra'));
        expect(friends.state.friendships.map((one) => one.username)).toEqual(['ola']);
        expect(friends.state.blocks).toEqual([{ id: 5, name: 'PETRA', username: 'petra' }]);
        expect(friends.state.notice).toEqual({ kind: 'blocked', name: 'PETRA' });
    });

    it("says a refusal of a row on the status line, never as the add field's error, and changes nothing", async () => {
        const { friends } = page({ block: async () => unavailable }, [row(1, 'petra')]);

        // A press on a row is no failure of the field: the outcome is "failed" (the status line), not "refused" (the field).
        expect(await friends.block(friends.state.friendships[0]!)).toBe('failed');

        expect(friends.state.error).toBeNull();
        expect(friends.state.notice).toEqual({ kind: 'refused', key: 'api.error.friend_unavailable' });
        expect(friends.state.friendships).toHaveLength(1);
        expect(friends.state.blocks).toEqual([]);
    });

    it.each([
        ['block', (friends: ReturnType<typeof page>['friends']) => friends.block(friends.state.friendships[0]!)],
        ['accept', (friends: ReturnType<typeof page>['friends']) => friends.accept(friends.state.friendships[0]!)],
        ['end', (friends: ReturnType<typeof page>['friends']) => friends.end(friends.state.friendships[0]!)],
    ])(
        'says the hourly count or the limit of a %s on the status line too, and leaves the field alone',
        async (_what, press) => {
            const throttled: Reply = { status: 429, body: { message: 'account.error.throttled' } };
            const { friends } = page(
                { block: async () => throttled, accept: async () => throttled, endFriendship: async () => throttled },
                [row(1, 'petra', 'pending', 'incoming')],
            );

            expect(await press(friends)).toBe('failed');

            expect(friends.state.error).toBeNull();
            expect(friends.state.notice).toEqual({ kind: 'refused', key: 'account.error.throttled' });
            expect(friends.state.friendships).toHaveLength(1);
        },
    );

    it('does not list a repeated block twice (a 200 is the same block)', async () => {
        const { friends } = page(
            {
                block: async () => ({
                    status: 200,
                    body: { block: { id: 5, user: { name: 'PETRA', username: 'petra' } } },
                }),
            },
            [row(1, 'petra')],
            [{ id: 5, name: 'PETRA', username: 'petra' }],
        );

        await friends.block(friends.state.friendships[0]!);

        expect(friends.state.blocks).toHaveLength(1);
    });
});

describe('unblocking', () => {
    it('lifts the block and brings nothing back: the friendship and the shares are gone', async () => {
        const { friends, calls } = page({}, [], [{ id: 5, name: 'PETRA', username: 'petra' }]);

        expect(await friends.unblock(friends.state.blocks[0]!)).toBe('done');

        expect(calls.unblock).toHaveBeenCalledWith({ id: 5, name: 'PETRA', username: 'petra' });
        expect(friends.state.blocks).toEqual([]);
        expect(friends.state.friendships).toEqual([]);
        expect(friends.state.notice).toEqual({ kind: 'unblocked', name: 'PETRA' });
    });

    it('keeps the block when the request did not go through', async () => {
        const { friends } = page(
            { unblock: async () => ({ status: 500 }), blocks: async () => ({ status: 0 }) },
            [],
            [{ id: 5, name: 'PETRA', username: 'petra' }],
        );

        expect(await friends.unblock(friends.state.blocks[0]!)).toBe('failed');

        expect(friends.state.blocks).toHaveLength(1);
    });
});

describe('reconciliation', () => {
    it('holds off writes and a reopen refresh until the pending badge read settles', async () => {
        let answer!: (reply: Reply) => void;
        const badges = vi.fn(() => new Promise<Reply>((resolve) => (answer = resolve)));
        const { api, calls } = fakeApi();
        const friends = createFriends({ api, friendships: [], blocks: [], badges });
        const first = friends.ask('nina');
        await vi.waitFor(() => expect(badges).toHaveBeenCalledOnce());
        expect(await friends.refresh()).toBe('busy');
        expect(await friends.ask('another')).toBe('busy');
        answer({ status: 200 });
        expect(await first).toBe('done');
        expect(calls.ask).toHaveBeenCalledOnce();
    });

    it('keeps writes locked until an uncertain response has been reconciled, without retrying the write', async () => {
        const friends = vi
            .fn()
            .mockResolvedValueOnce({ status: 0 })
            .mockResolvedValueOnce({
                status: 200,
                body: { friendships: [wire(9, 'nina', 'pending')] },
            });
        const ask = vi.fn(async () => ({ status: 0 }));
        const model = page({ ask, friends }).friends;
        await model.ask('nina');
        expect(model.state.needsRefresh).toBe(true);
        expect(await model.ask('nina')).toBe('busy');
        expect(await model.refresh()).toBe('done');
        expect(model.state.needsRefresh).toBe(false);
        expect(model.state.friendships).toEqual([row(9, 'nina', 'pending')]);
        expect(ask).toHaveBeenCalledOnce();
    });
});

describe('independent relationship and badge results', () => {
    it('keeps the successful action when refreshing the badges fails', async () => {
        const { api } = fakeApi();
        const model = createFriends({ api, friendships: [], blocks: [], badges: async () => ({ status: 0 }) });
        expect(await model.ask('nina')).toBe('done');
        expect(model.state.notice).toEqual({ kind: 'request_sent', id: 30, name: 'NINA' });
        expect(model.state.badgesFailed).toBe(true);
        expect(model.state.needsRefresh).toBe(false);
    });

    it('replaces an obsolete relationship with the current relationship for the username', async () => {
        const { friends } = page(
            {
                friends: async () => ({
                    status: 200,
                    body: { friendships: [wire(30, 'nina', 'pending'), wire(8, 'rest')] },
                }),
            },
            [row(10, 'nina'), row(8, 'rest')],
        );
        await friends.ask('nina');
        expect(friends.state.friendships.map((item) => item.id)).toEqual([30, 8]);
    });
});

it('refreshes before deciding whether a previously held username belongs to a renamed friend', async () => {
    const friends = vi.fn(async () => ({
        status: 200,
        body: { friendships: [wire(30, 'nina', 'pending'), wire(10, 'renamed')] },
    }));
    const model = page({ friends }, [row(10, 'nina')]).friends;
    expect(await model.ask('nina')).toBe('done');
    expect(model.state.friendships.map((row) => row.username)).toEqual(['nina', 'renamed']);
    expect(friends).toHaveBeenCalledOnce();
});

it('reconciles a reused blocked username without losing a committed request or the badge update on failure', async () => {
    const blocks = vi.fn(async () => ({ status: 503 }));
    const { api } = fakeApi({ blocks });
    const badges = vi.fn(async () => ({ status: 200 }));
    const model = createFriends({
        api,
        badges,
        friendships: [],
        blocks: [{ id: 1, name: 'Former', username: 'nina' }],
    });
    expect(await model.ask('nina')).toBe('done');
    expect(blocks).toHaveBeenCalledOnce();
    expect(model.state.needsRefresh).toBe(true);
    expect(model.state.notice).toEqual({ kind: 'request_sent', id: 30, name: 'NINA' });
    expect(badges).toHaveBeenCalledOnce();
});

it.each([true, false])(
    'preserves the result of a waiting Ask through a queued read, accepted = %s',
    async (accepted) => {
        const model = page(accepted ? {} : { ask: async () => unavailable }).friends;
        await model.ask('nina');
        expect(await model.refresh(true)).toBe('done');
        if (accepted) expect(model.state.notice).toEqual({ kind: 'request_sent', id: 30, name: 'NINA' });
        else expect(model.state.error).toBe('api.error.friend_unavailable');
    },
);

it.each([
    [0, 'uncertain'],
    [412, 'changed'],
] as const)('a queued read restores the %s outcome after an unsuccessful reconciliation', async (status, kind) => {
    const friends = vi
        .fn()
        .mockResolvedValueOnce({ status: 0 })
        .mockResolvedValueOnce({ status: 200, body: { friendships: [] } });
    const model = page({ friends, ask: async () => ({ status }) }).friends;
    await model.ask('nina');
    expect(model.state.needsRefresh).toBe(true);
    expect(await model.refresh(true)).toBe('done');
    expect(model.state.needsRefresh).toBe(false);
    expect(model.state.notice).toEqual({ kind });
});

it.each(['end', 'block'] as const)('conceals on %s and reauthorizes before the separate badge read', async (action) => {
    const { api } = fakeApi();
    const release = vi.fn();
    const changing = vi.fn(() => release);
    let answer!: (reply: Reply) => void;
    const badges = vi.fn(() => new Promise<Reply>((done) => (answer = done)));
    const model = createFriends({ api, friendships: [row(21, 'petra')], blocks: [], badges, changing });
    const pending = model[action](row(21, 'petra'));
    expect(changing).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(badges).toHaveBeenCalledOnce());
    expect(release).toHaveBeenCalledOnce();
    expect(model.state.working).toBe(true);
    answer({ status: 200 });
    expect(await pending).toBe('done');
});
it('holds the Friends write lock through offer reconciliation and preserves explicit refusals', async () => {
    const { friends } = page({
        friends: async () => ({ status: 200, body: { friendships: [wire(22, 'petra', 'pending')] } }),
    });
    let resolve!: (reply: Reply) => void;
    const pending = friends.offer(() => new Promise((done) => (resolve = done)));
    expect(friends.state.working).toBe(true);
    expect(await friends.refresh()).toBe('busy');
    expect(await friends.ask('other')).toBe('busy');
    resolve({ status: 201, body: { friendship_id: 22 } });
    expect(await pending).toBe('done');
    expect(friends.state.notice?.kind).toBe('request_sent');
    expect(await friends.offer(async () => ({ status: 429, body: { message: 'account.error.throttled' } }))).toBe(
        'refused',
    );
    expect(friends.state.error).toBe('account.error.throttled');
    expect(await friends.offer(async () => ({ status: 412 }))).toBe('failed');
    expect(friends.state.notice?.kind).toBe('changed');
});

it('applies authoritative removals even when blocks are still pending and ultimately fail', async () => {
    let release!: (reply: Reply) => void;
    const { api } = fakeApi({ blocks: () => new Promise((done) => (release = done)) });
    const friends = createFriends({ api, friendships: [row(1, 'walker')], blocks: [] });
    const pending = friends.refresh();
    await Promise.resolve();
    await Promise.resolve();
    expect(friends.state.friendships).toEqual([]);
    release({ status: 0 });
    expect(await pending).toBe('failed');
    expect(friends.state.friendships).toEqual([]);
});

it.each(['accept', 'ask'] as const)(
    'sends an exact %s receipt to the map before unrelated badges finish',
    async (method) => {
        const grant = {
            friendship_id: 21,
            epoch: 3,
            uuid: '11111111-1111-1111-1111-111111111111',
            source: '22222222-2222-2222-2222-222222222222',
        };
        const receipt = async () => ({
            status: method === 'accept' ? 200 : 201,
            body: { friendship: wire(21, 'petra'), live_offer: grant },
        });
        const { api } = fakeApi({ accept: receipt, ask: receipt });
        const incoming = row(21, 'petra', 'pending', 'incoming');
        let release!: (reply: Reply) => void;
        const badges = vi.fn(() => new Promise<Reply>((done) => (release = done)));
        const friends = createFriends({ api, friendships: [incoming], blocks: [], badges });
        const show = vi.fn();
        const action = method === 'accept' ? friends.accept(incoming, show) : friends.ask('petra', show);
        await vi.waitFor(() => expect(badges).toHaveBeenCalledOnce());
        expect(show).toHaveBeenCalledExactlyOnceWith(grant);
        release({ status: 200 });
        await action;
    },
);

describe('a write that ends while the page is hidden', () => {
    it.each([true, false])('reads nothing until the page is seen again (by the same viewer: %s)', async (same) => {
        const friends = vi.fn(async (): Promise<Reply> => ({
            status: 200,
            body: { friendships: [wire(30, 'nina', 'pending')] },
        }));
        const badges = vi.fn(async (): Promise<Reply> => ({ status: 200 }));
        const { api } = fakeApi({ friends });
        let hidden = true;
        let see!: (same: boolean) => void;
        const seen = new Promise<boolean>((resolve) => (see = resolve));
        const model = createFriends({
            api,
            friendships: [],
            blocks: [],
            badges,
            seenAgain: () => (hidden ? seen : undefined),
        });

        const sent = model.offer(async () => ({ status: 201, body: { friendship_id: 30 } }));
        await new Promise((resolve) => setTimeout(resolve));
        expect(friends).not.toHaveBeenCalled();
        expect(badges).not.toHaveBeenCalled();
        expect(model.state.working).toBe(true);

        hidden = false;
        see(same);
        expect(await sent).toBe(same ? 'done' : 'failed');
        expect(friends).toHaveBeenCalledTimes(same ? 1 : 0);
        expect(badges).toHaveBeenCalledTimes(same ? 1 : 0);
    });
});
