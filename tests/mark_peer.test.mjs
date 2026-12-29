/** The narrow Mark commands consume exact identities and keep the server's unsafe fallbacks closed. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { markLiveEpoch, requestMarkLive, stopMarkLive } from '../bin/agent/mark-live.mjs';
import { acceptMarkRequests, markOptions, markPeer, parseMarkOptions } from '../bin/agent/mark-peer.mjs';

const peer = 'walk_peer';
const friend = (id, username, state = 'pending', direction = 'incoming') => ({
    id,
    state,
    direction,
    user: { username },
});
const response = (status, data) => ({ status, data });

function responses(...steps) {
    let index = 0;
    return {
        request: async (path, options) => {
            const expected = steps[index++];
            assert.ok(expected, 'unexpected extra HTTP request');
            assert.equal(path, expected.path);
            assert.deepEqual(options, expected.options);
            return expected.answer;
        },
        done: () => {
            assert.equal(index, steps.length);
        },
    };
}

test('the walking panel accepts exact incoming rows and skips a cancelled request and its own invitation', async () => {
    const { request, done } = responses(
        {
            path: '/account/friends',
            answer: response(200, {
                friendships: [
                    friend(8, 'existing', 'accepted'),
                    friend(4, peer),
                    friend(6, 'gone'),
                    friend(5, 'waiting', 'pending', 'outgoing'),
                ],
            }),
        },
        {
            path: '/account/friends/4/conditional/accept',
            options: { method: 'POST', json: { username: peer } },
            answer: response(200, { friendship: friend(4, peer, 'accepted') }),
        },
        {
            path: '/account/friends/6/conditional/accept',
            options: { method: 'POST', json: { username: 'gone' } },
            answer: response(412),
        },
    );
    assert.deepEqual(await acceptMarkRequests(request, new AbortController().signal), [4, 8]);
    done();
});

test('typed options reject arbitrary addresses, settings, actions, and implicit cross requests', () => {
    assert.deepEqual(parseMarkOptions(['--peer=walk_peer', '--walk=loop', '--hide-ends-m=2000', '--gpx=off']), {
        peer,
        walk: 'loop',
        hideEndsM: 2000,
        gpx: false,
    });
    for (const [action, options] of [
        ['request', {}],
        ['request', { peer: 'walk_peer_more-than' }],
        ['request', { peer: 'walk_peer/accept' }],
        ['request', { peer: 'Walk_Peer' }],
        ['share', { peer, walk: 'trip-id' }],
        ['share', { peer, walk: 'loop', kind: 'all_friends' }],
        ['share', { peer, walk: 'loop', gpx: 'false' }],
        ['share', { peer, walk: 'loop', hideEndsM: 2001 }],
        ['demo', { peer, cross: true }],
        ['ensure', { peer }],
        ['invites', { invites: null }],
    ])
        assert.throws(() => markOptions(action, options), /make help/);
    assert.throws(() => markOptions('request', { peer: 'mark_skog' }), /peer is unavailable/);
    for (const options of [
        ['--cross=0'],
        ['--peer=walk_peer', '--peer=walk_dup'],
        ['--gpx=false'],
        ['--hide-ends-m=1e2'],
    ])
        assert.throws(() => parseMarkOptions(options), /make help/);
});

test('Make passes explicit peer assignments as inert text', (t) => {
    const folder = mkdtempSync(join(tmpdir(), 'turlink-mark-args-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const marker = join(folder, 'expanded');
    for (const value of [`$(shell touch ${marker})`, `bad'; touch ${marker}; '`]) {
        assert.throws(() => execFileSync('make', ['mark-request', 'peer=' + value], { stdio: 'pipe' }));
        assert.equal(existsSync(marker), false);
    }
    const setup = execFileSync('make', ['-n', 'mark-status'], { env: { ...process.env, peer }, encoding: 'utf8' });
    assert.doesNotMatch(setup, /--peer/);
    const cross = execFileSync('make', ['-n', 'mark-request', 'peer=' + peer, 'cross=1'], { encoding: 'utf8' });
    assert.match(cross, /request --peer='walk_peer'.*--cross='1'/);
});

test('Make cannot inherit a live recipient or replacement decision into any offer', () => {
    const liveTripId = '42c6bdfd-09c8-4fe7-89de-6c45bedc8036';
    const env = { ...process.env, MAKEFLAGS: 'live_trip_id=' + liveTripId };
    const plain = execFileSync('make', ['-n', 'mark-request', 'peer=' + peer], { env, encoding: 'utf8' });
    assert.doesNotMatch(plain, /--live-trip-id/);
    const literal = '$(TURLINK_MARK_TEST_INERT)';
    for (const target of ['mark-request-live', 'mark-reoffer-live']) {
        assert.throws(() =>
            execFileSync('make', ['-n', target, 'live_trip_id=' + liveTripId], {
                env: { ...process.env, MAKEFLAGS: 'peer=' + peer + ' after=' + liveTripId },
                stdio: 'pipe',
            }),
        );
    }
    const help = execFileSync('make', ['help-mark', 'live_trip_id=' + literal, 'after=' + literal], {
        encoding: 'utf8',
    });
    assert.match(help, /node bin\/agent\/dev-friend.mjs request-live --peer=USERNAME --live-trip-id=UUID/);
    assert.match(help, /node bin\/agent\/dev-friend.mjs reoffer-live .*--after=DECISION_UUID/);
    assert.deepEqual(parseMarkOptions(['--peer=' + peer, '--live-trip-id=' + liveTripId, '--after=' + liveTripId]), {
        peer,
        liveTripId,
        after: liveTripId,
    });
    const makefile = readFileSync('Makefile', 'utf8');
    assert.match(makefile, /^unexport .*\blive_trip_id\b.*\bafter\b/m);
    assert.equal(markOptions('request-live', { peer, liveTripId }).liveTripId, liveTripId);
    assert.equal(markOptions('reoffer-live', { peer, liveTripId, after: liveTripId }).liveTripId, liveTripId);
    for (const [action, options] of [
        ['request', { peer, liveTripId }],
        ['request-live', { peer }],
        ['reoffer-live', { peer, liveTripId }],
        ['request-live', { peer, liveTripId, after: liveTripId }],
        ['request-live', { peer, liveTripId: 'active' }],
        ['request-live', { peer, liveTripId, cross: true }],
        ['request-live', { liveTripId }],
        ['demo', { peer, liveTripId }],
        ['share', { peer, liveTripId, walk: 'loop' }],
    ])
        assert.throws(() => markOptions(action, options), /make help/);
});

test('request uses only an explicit exact cross and never repeats a failed lookup', async () => {
    const { request, done } = responses(
        {
            path: '/account/friends',
            answer: response(200, { friendships: [friend(5, peer + '_other'), friend(12, peer)] }),
        },
        {
            path: '/account/friends/conditional',
            options: { method: 'POST', json: { username: peer, incoming_id: 12 } },
            answer: response(422, { message: 'api.error.friend_unavailable', detail: 'private reason' }),
        },
    );
    await assert.rejects(markPeer('request', { peer, cross: true }, request, {}), {
        message: 'The peer is unavailable.',
    });
    done();
});

test('an ordinary outgoing request points to acceptance and status', async () => {
    const { request, done } = responses(
        { path: '/account/friends', answer: response(200, { friendships: [] }) },
        {
            path: '/account/friends/conditional',
            options: { method: 'POST', json: { username: peer } },
            answer: response(201, { friendship: friend(12, peer, 'pending', 'outgoing') }),
        },
    );
    const result = await markPeer('request', { peer }, request, {});
    assert.equal(result.outcome, 'requested');
    assert.match(result.next, /Accept Mark’s request.*mark-status peer=walk_peer/);
    assert.doesNotMatch(result.next, /demo|share/);
    done();
});

test('a refused cancel reads current state and never falls back to removal', async () => {
    const { request, done } = responses(
        { path: '/account/friends', answer: response(200, { friendships: [friend(5, peer, 'pending', 'outgoing')] }) },
        {
            path: '/account/friends/5/conditional',
            options: { method: 'DELETE', json: { username: peer, action: 'cancel' } },
            answer: response(412),
        },
        { path: '/account/friends', answer: response(200, { friendships: [friend(5, peer, 'accepted', 'outgoing')] }) },
    );
    await assert.rejects(markPeer('cancel', { peer }, request, {}), /relationship: accepted/);
    done();
});

test('inbox traverses pages, counts one exact username, and writes nothing', async () => {
    const share = (username, uuid, gpx, unseen) => ({
        uuid,
        gpx,
        new: unseen,
        access: 'friend',
        owner: { username },
        cut: { start_m: 200, end_m: 200, empty: false },
    });
    const own = share(peer, '00000000-0000-4000-8000-000000000001', false, true);
    const { request, done } = responses(
        { path: '/account/friends', answer: response(200, { friendships: [friend(5, peer, 'accepted')] }) },
        {
            path: '/account/trips/shared?limit=100',
            answer: response(200, {
                trips: [own, share(peer + '_other', '00000000-0000-4000-8000-000000000002', true, true)],
                next_cursor: 'opaque +/=',
            }),
        },
        {
            path: '/account/trips/shared?limit=100&cursor=opaque+%2B%2F%3D',
            answer: response(200, { trips: [own, share(peer, '00000000-0000-4000-8000-000000000003', true, false)] }),
        },
    );
    assert.deepEqual(
        await markPeer('inbox', { peer }, request, {}, { badges: { friend_requests: 1, shared_trips: 2 } }),
        {
            peer,
            relationship: 'accepted',
            outcome: 'checked',
            matching: 2,
            unseen: 1,
            rights: [
                { startM: 200, endM: 200, empty: false, gpx: false, count: 1 },
                { startM: 200, endM: 200, empty: false, gpx: true, count: 1 },
            ],
            badges: { friendRequests: 1, sharedTrips: 2 },
        },
    );
    done();
});

test('demo shares only the pinned accepted friendship and an older app does not receive a fallback write', async () => {
    const { request, done } = responses(
        { path: '/account/friends', answer: response(200, { friendships: [friend(5, peer, 'accepted')] }) },
        {
            path: '/account/trips/00000000-0000-4000-8000-000000000001/friend-share/5?username=walk_peer',
            answer: response(404),
        },
    );
    const entry = { fixtures: { loop: { phase: 'finished', uuid: '00000000-0000-4000-8000-000000000001' } } };
    const output = await markPeer('demo', { peer }, request, entry, {}, { loop: 'finished' });
    assert.equal(output.outcome, 'incomplete');
    assert.equal(output.shares.loop, 'pending');
    assert.match(output.next, /HTTP 404/);
    done();
});

test('blocking a known peer binds the observed friendship and stops on a stale response', async () => {
    const { request, done } = responses(
        { path: '/account/friends', answer: response(200, { friendships: [friend(5, peer)] }) },
        { path: '/account/blocks', answer: response(200, { blocks: [] }) },
        {
            path: '/account/blocks/conditional',
            options: {
                method: 'POST',
                json: { username: peer, expected: { id: 5, state: 'pending', direction: 'incoming' } },
            },
            answer: response(412),
        },
        { path: '/account/friends', answer: response(200, { friendships: [friend(6, peer, 'accepted')] }) },
    );
    const progress = {};
    await assert.rejects(
        markPeer('block', { peer }, request, {}, undefined, undefined, progress),
        /relationship: accepted/,
    );
    assert.equal(progress.relationship, 'accepted');
    done();
});

test('status checks that the invite preference is a boolean before returning it', async () => {
    const { request, done } = responses({
        path: '/account/friends',
        answer: response(200, { friendships: [friend(5, peer)] }),
    });
    await assert.rejects(markPeer('status', { peer }, request, {}, { invites: 'false' }), /invite preference/);
    done();
});

test('demo reports both missing and unverified grants without submitting an untrusted revision', async () => {
    const { request, done } = responses(
        { path: '/account/friends', answer: response(200, { friendships: [friend(5, peer, 'accepted')] }) },
        {
            path: '/account/trips/00000000-0000-4000-8000-000000000001/friend-share/5?username=walk_peer',
            answer: response(200, { share: null }),
        },
    );
    const entry = { fixtures: { loop: { phase: 'finished', uuid: '00000000-0000-4000-8000-000000000001' } } };
    const output = await markPeer(
        'demo',
        { peer },
        request,
        entry,
        {},
        { loop: 'finished', 'out-and-back': 'missing' },
    );
    assert.deepEqual(output.shares, { 'out-and-back': 'fixture-unavailable', loop: 'fixture-unverified' });
    assert.equal(output.outcome, 'incomplete');
    assert.match(output.next, /make mark-repair/);
    done();
});

test('a partial demo keeps the accepted pair and first grant without disclosing a failed response', async () => {
    const fixtures = Object.fromEntries(
        ['loop', 'out-and-back'].map((key) => [key, { uuid: key, phase: 'finished', revision: 'a'.repeat(64) }]),
    );
    const history = { loop: 'finished', 'out-and-back': 'finished' };
    const secret = 'body-and-session-must-stay-private';
    for (const failure of ['throttle', 'lost', 'invalid', 'read', 'first']) {
        const calls = [];
        const request = async (path, options) => {
            calls.push([path, options?.method]);
            if (path === '/account/friends') return response(200, { friendships: [friend(8, peer)] });
            if (path.endsWith('/accept')) return response(200, { friendship: friend(8, peer, 'accepted') });
            const second = path.includes('out-and-back');
            if (!options) {
                if (failure === 'read' && second) throw new Error(secret);
                return response(200, { share: null });
            }
            if (failure === 'first' || (failure === 'throttle' && second)) return response(429, { error: secret });
            if (failure === 'lost' && second) throw new Error(secret);
            if (failure === 'invalid' && second) return response(201, { share: { id: secret } });
            return response(201, {
                share: { id: '00000000-0000-4000-8000-000000000001', version: '7', hide_ends_m: 200, gpx: false },
            });
        };
        const result = await markPeer('demo', { peer }, request, { fixtures }, {}, history);
        assert.equal(result.outcome, 'incomplete');
        assert.equal(result.relationship, 'accepted');
        assert.equal(result.friendship, 'accepted');
        assert.deepEqual(result.shares, {
            loop: failure === 'first' ? 'pending' : 'created',
            'out-and-back': ['lost', 'invalid'].includes(failure) ? 'indeterminate' : 'pending',
        });
        assert.equal(calls.length, failure === 'first' ? 4 : failure === 'read' ? 5 : 6);
        if (['first', 'throttle'].includes(failure)) assert.match(result.next, /429/);
        assert.ok(!JSON.stringify(result).includes(secret));
    }
});

test('an owned block supersedes a stale accepted relationship for both block actions', async () => {
    const prior = { path: '/account/friends', answer: response(200, { friendships: [friend(14, peer, 'accepted')] }) };
    const block = {
        path: '/account/blocks',
        answer: response(200, { blocks: [{ id: 71, user: { username: peer } }] }),
    };
    for (const action of ['block', 'unblock']) {
        const remove = {
            path: '/account/blocks/71/conditional',
            options: { method: 'DELETE', json: { username: peer } },
            answer: response(204),
        };
        const { request, done } = responses(prior, block, ...(action === 'unblock' ? [remove] : []));
        assert.deepEqual(await markPeer(action, { peer }, request, {}), {
            peer,
            relationship: 'absent',
            outcome: action === 'block' ? 'unchanged' : 'unblocked',
        });
        done();
    }
    const refused = {
        path: '/account/blocks/71/conditional',
        options: { method: 'DELETE', json: { username: peer } },
        answer: response(503),
    };
    const progress = {};
    const { request, done } = responses(prior, block, refused);
    await assert.rejects(markPeer('unblock', { peer }, request, {}, undefined, undefined, progress), /HTTP 503/);
    assert.equal(progress.relationship, 'absent');
    done();
});

test('only an accepted peer can authorize clearing the account-wide shared trip badge', async () => {
    for (const row of [undefined, friend(14, peer), friend(14, peer, 'pending', 'outgoing')]) {
        const { request, done } = responses({
            path: '/account/friends',
            answer: response(200, { friendships: row ? [row] : [] }),
        });
        await assert.rejects(markPeer('seen', { peer }, request, {}), /relationship: (absent|incoming|outgoing)/);
        done();
    }
    const { request, done } = responses(
        { path: '/account/friends', answer: response(200, { friendships: [friend(14, peer, 'accepted')] }) },
        { path: '/account/trips/shared/seen', options: { method: 'POST' }, answer: response(204) },
    );
    assert.deepEqual(await markPeer('seen', { peer }, request, {}), {
        peer,
        relationship: 'accepted',
        outcome: 'seen',
        scope: 'account',
    });
    done();
});

function offeredWalk() {
    const generation = 'a'.repeat(64);
    const proof = { generation, epoch: 0, next_seq: 1, revision: 'b'.repeat(64), version: 'c'.repeat(64) };
    const walk = {
        uuid: '42c6bdfd-09c8-4fe7-89de-6c45bedc8036',
        generation,
        revision: proof.revision,
        nextSeq: 1,
        liveSecret: 's'.repeat(43),
        live: { peer, proof, confirmation: 'c2a984a8-b17d-4978-984e-b3df61a39c55', friendshipId: 42 },
    };
    const state = {
        generation,
        epoch: 1,
        consent_epoch: 1,
        version: 'd'.repeat(64),
        pulse: 0,
        server_ms: 1000,
        source_until_ms: 31_000,
        grant_until_ms: 900_000,
        active: true,
        audience: [{ id: 42, state: 'pending' }],
    };
    return { walk, state };
}

for (const win of ['friendship read', 'lease write']) {
    test('acceptance during the ' + win + ' preserves and renews the exact pending offer', async () => {
        const { walk, state } = offeredWalk();
        const accept = () => {
            state.audience[0].state = 'accepted';
            state.version = 'e'.repeat(64);
        };
        const request = async (path, options) => {
            assert.notEqual(options?.method, 'DELETE');
            if (path === '/account/friends') {
                if (win === 'friendship read') accept();
                return response(200, { friendships: [friend(42, peer, state.audience[0].state, 'outgoing')] });
            }
            if (path.endsWith('/lease')) {
                if (win === 'lease write') accept();
                if (options.json.version !== state.version) return response(412);
                assert.equal(options.json.confirmation, walk.live.confirmation);
                state.pulse++;
            }
            return response(200, structuredClone(state));
        };
        assert.equal(await markLiveEpoch(walk, request, () => {}), 1);
        assert.equal(state.pulse, 1);
    });
}

test('an invisible live request is fenced before another upload even when it commits during Stop', async () => {
    const { walk, state } = offeredWalk();
    delete walk.live.friendshipId;
    const deletes = [];
    const request = async (_path, options) => {
        if (!options)
            return response(
                200,
                deletes.length
                    ? state
                    : {
                          ...state,
                          epoch: 0,
                          consent_epoch: 0,
                          version: walk.live.proof.version,
                          active: false,
                          audience: [],
                      },
            );
        assert.equal(options.method, 'DELETE');
        deletes.push(options.json);
        if (deletes.length === 1) return response(412);
        Object.assign(state, { epoch: 2, active: false, audience: [] });
        return response(204);
    };
    assert.equal(await markLiveEpoch(walk, request, () => {}), undefined);
    assert.deepEqual(
        deletes.map(({ epoch }) => epoch),
        [0, 1],
    );
    assert.equal(deletes[1].confirmation, walk.live.confirmation);
});

test('Stop refuses an unexplained audience when a reservation snapshot predates its offer', async () => {
    const { walk, state } = offeredWalk();
    delete walk.live;
    await assert.rejects(
        stopMarkLive(
            walk,
            async (_path, options) => {
                assert.equal(options, undefined);
                return response(200, state);
            },
            () => {},
        ),
        /restore.*stop-sharing.*60 seconds/i,
    );
});

test('a resolved refusal cannot issue another operation when the username becomes available', async () => {
    const { walk, state } = offeredWalk();
    delete walk.live;
    const operations = [];
    const request = async (path, options) => {
        if (path === '/account/friends') return response(200, { friendships: [] });
        if (options) {
            operations.push(options.json.operation);
            return response(422, { message: 'api.error.friend_unavailable' });
        }
        return response(200, { ...state, epoch: 0, consent_epoch: 0, active: false, audience: [] });
    };
    for (let i = 0; i < 2; i++) await assert.rejects(requestMarkLive(walk, peer, request, () => {}));
    assert.equal(new Set(operations).size, 1);
    assert.equal(walk.live.confirmation, operations[0]);
});

function emptySource(state) {
    return { ...state, epoch: 0, consent_epoch: 0, active: false, audience: [] };
}

test('restored pre-request and refused snapshots replay the same operation and public decision', async () => {
    const { walk, state } = offeredWalk();
    delete walk.live;
    const original = structuredClone(walk);
    const operations = [];
    const request = async (path, options) => {
        if (path === '/account/friends') return response(200, { friendships: [] });
        if (!options) return response(200, emptySource(state));
        operations.push(options.json.operation);
        return response(422, { message: 'api.error.friend_unavailable' });
    };
    const send = async (snapshot, name, after) => {
        const copy = structuredClone(snapshot);
        await assert.rejects(requestMarkLive(copy, name, request, () => {}, after));
        assert.ok(copy.live.resolved);
        assert.notEqual(copy.live.resolved, copy.live.confirmation);
        return copy;
    };
    const first = await send(original, peer);
    const second = await send(first, peer, first.live.resolved);
    original.revision = 'e'.repeat(64);
    original.nextSeq++;
    const replay = await send(original, 'renamed_peer');
    assert.equal(replay.live.resolved, first.live.resolved);
    const again = await send(replay, peer, replay.live.resolved);
    assert.equal(again.live.resolved, second.live.resolved);
    assert.equal(operations[0], operations[2]);
    assert.equal(operations[1], operations[3]);
    assert.notEqual(operations[0], operations[1]);
});

test('restoring resolved A after cancelled B cannot make a new offer at its newer epoch', async () => {
    const { walk, state } = offeredWalk();
    delete walk.live;
    let source = emptySource(state);
    let writes = 0;
    let pair;
    const request = async (path, options) => {
        if (path === '/account/friends') return response(200, { friendships: pair ? [pair] : [] });
        if (!options) return response(200, source);
        if (++writes === 1) return response(422, { message: 'api.error.friend_unavailable' });
        source = state;
        pair = friend(42, peer, 'pending', 'outgoing');
        return response(201, { friendship_id: 42 });
    };
    await assert.rejects(requestMarkLive(walk, peer, request, () => {}));
    const saved = structuredClone(walk);
    const after = walk.live.resolved;
    await requestMarkLive(walk, peer, request, () => {}, after);
    pair = undefined;
    source = { ...state, active: false, audience: [] };
    await assert.rejects(requestMarkLive(saved, peer, request, () => {}, after));
    assert.equal(writes, 2);
});

for (const prior of ['missing', 'resolved']) {
    test('Stop fences a delayed POST when the restored local decision is ' + prior, async () => {
        const { walk, state } = offeredWalk();
        if (prior === 'missing') delete walk.live;
        else Object.assign(walk.live, { resolved: walk.uuid, resolvedEpoch: 0, resolvedConsentEpoch: 0 });
        let fences = 0;
        const request = async (_path, options) => {
            if (!options) return response(200, fences ? state : emptySource(state));
            assert.equal(options.method, 'DELETE');
            assert.deepEqual(options.json, { generation: walk.generation, epoch: 0 });
            fences++;
            return response(412);
        };
        await assert.rejects(
            stopMarkLive(walk, request, () => {}),
            /saved|restore|stop-sharing/i,
        );
        assert.equal(fences, 1);
    });
}

test('Stop without a saved offer succeeds only after fencing the exact empty epoch', async () => {
    const { walk, state } = offeredWalk();
    delete walk.live;
    let fenced = false;
    await stopMarkLive(
        walk,
        async (_path, options) => {
            if (!options) return response(200, { ...emptySource(state), epoch: Number(fenced) });
            assert.equal(options.method, 'DELETE');
            assert.deepEqual(options.json, { generation: walk.generation, epoch: 0 });
            fenced = true;
            return response(204);
        },
        () => {},
    );
    assert.ok(fenced);
});

test('a 412 receipt resolves only after verifying an empty audience of this generation', async () => {
    for (const result of ['current', 'changed', 'occupied', 'unknown']) {
        const { walk, state } = offeredWalk();
        delete walk.live;
        let sent = false;
        const request = async (path, options) => {
            if (path === '/account/friends') return response(200, { friendships: [] });
            if (options) {
                sent = true;
                return response(412);
            }
            if (sent && result === 'changed')
                return response(200, { ...emptySource(state), generation: 'e'.repeat(64) });
            if (sent && result === 'occupied') return response(200, state);
            if (sent && result === 'unknown') return response(503);
            return response(200, emptySource(state));
        };
        await assert.rejects(requestMarkLive(walk, peer, request, () => {}));
        assert.equal(Boolean(walk.live.resolved), result === 'current');
    }
});

test('receipt recovery withdraws the exact offer after the original peer is renamed', async () => {
    const { walk, state } = offeredWalk();
    delete walk.live.friendshipId;
    let withdrawn;
    const request = async (path, options) => {
        if (path === '/account/friends') return response(200, { friendships: [] });
        if (path.endsWith('/requests')) return response(201, { friendship_id: 42 });
        if (options) {
            assert.equal(options.method, 'DELETE');
            withdrawn = options.json;
            Object.assign(state, { epoch: 2, active: false, audience: [] });
            return response(204);
        }
        return response(200, state);
    };
    assert.equal(await markLiveEpoch(walk, request, () => {}), undefined);
    assert.deepEqual(withdrawn, { generation: walk.generation, epoch: 1, confirmation: walk.live.confirmation });
    assert.ok(walk.live.resolved);
});

test('restoring a snapshot before a withdrawn unrecorded request cannot offer again', async () => {
    const { walk, state } = offeredWalk();
    delete walk.live;
    const snapshot = structuredClone(walk);
    const source = emptySource(state);
    let sent = 0;
    const request = async (path, options) => {
        if (path === '/account/friends') return response(200, { friendships: [] });
        if (!options) return response(200, structuredClone(source));
        if (options.method === 'DELETE') {
            assert.equal(options.json.epoch, 0);
            source.epoch++;
            return response(204);
        }
        sent++;
        throw new Error('No server receipt');
    };
    await assert.rejects(
        requestMarkLive(walk, peer, request, () => {}),
        /No server receipt/,
    );
    await stopMarkLive(walk, request, () => {});
    assert.equal(source.epoch, 1);
    assert.equal(source.consent_epoch, 0);
    await assert.rejects(requestMarkLive(snapshot, peer, request, () => {}));
    assert.equal(sent, 1);
    await assert.rejects(
        requestMarkLive(walk, peer, request, () => {}, walk.live.resolved),
        /No server receipt/,
    );
    assert.equal(sent, 2);
});

for (const changed of [false, true]) {
    test(
        'a repeated Stop with a lost reply ' +
            (changed ? 'cannot adopt later consent' : 'recovers one exact empty epoch'),
        async () => {
            const { walk, state } = offeredWalk();
            delete walk.live;
            const source = emptySource(state);
            let deletes = 0;
            let writes = 0;
            let saved;
            const save = () => {
                saved = structuredClone(walk);
            };
            const request = async (path, options) => {
                if (path === '/account/friends') return response(200, { friendships: [] });
                if (!options) return response(200, structuredClone(source));
                if (options.method === 'POST') {
                    writes++;
                    return response(422, { message: 'api.error.friend_unavailable' });
                }
                deletes++;
                assert.equal(options.json.epoch, source.epoch);
                source.epoch++;
                if (changed) source.consent_epoch = source.epoch;
                throw new Error('Lost Stop reply');
            };
            await assert.rejects(requestMarkLive(walk, peer, request, save));
            const after = walk.live.resolved;
            await assert.rejects(stopMarkLive(walk, request, save), /Lost Stop reply/);
            const restored = saved;
            if (changed) {
                await assert.rejects(stopMarkLive(restored, request, () => {}));
                await assert.rejects(requestMarkLive(restored, peer, request, () => {}, after));
                assert.equal(writes, 1);
            } else {
                await stopMarkLive(restored, request, () => {});
                assert.notEqual(restored.live.resolved, after);
                await assert.rejects(
                    requestMarkLive(restored, peer, request, () => {}, after),
                    /ended or changed/,
                );
                assert.equal(restored.live.resolvedEpoch, 1);
                await assert.rejects(
                    requestMarkLive(restored, peer, request, () => {}, restored.live.resolved),
                    /unavailable/,
                );
                assert.equal(writes, 2);
            }
            assert.equal(deletes, 1);
        },
    );
}

test('abandon fences the current empty source even after an older resolution but never touches a replacement', async () => {
    const { walk, state } = offeredWalk();
    Object.assign(walk.live, { resolved: walk.uuid, resolvedEpoch: 0, resolvedConsentEpoch: 0 });
    let source = { ...emptySource(state), epoch: 3 };
    const deletes = [];
    const request = async (_path, options) => {
        if (!options) return response(200, source);
        deletes.push(options.json);
        source.epoch++;
        return response(204);
    };
    const abandon = () => stopMarkLive(walk, request, () => {}, { abandon: true });
    await abandon();
    source = state;
    await assert.rejects(abandon(), /saved decision/);
    source = { ...state, generation: 'f'.repeat(64) };
    await abandon();
    assert.deepEqual(deletes, [{ generation: walk.generation, epoch: 3 }]);
});

for (const prior of ['absent', 'resolved']) {
    test('a fresh conflict fences a delayed offer once when the local decision is ' + prior, async () => {
        const { walk, state } = offeredWalk();
        walk.conflict = 'route';
        if (prior === 'absent') delete walk.live;
        else Object.assign(walk.live, { resolved: walk.uuid, resolvedEpoch: 0, resolvedConsentEpoch: 0 });
        const source = emptySource(state);
        const deletes = [];
        const request = async (_path, options) => {
            if (!options) return response(200, structuredClone(source));
            assert.equal(options.method, 'DELETE');
            deletes.push(options.json);
            source.epoch++;
            return response(204);
        };
        const fence = () => stopMarkLive(walk, request, () => {}, { conflict: true });
        await fence();
        await fence();
        assert.deepEqual(deletes, [{ generation: walk.generation, epoch: 0 }]);
        assert.equal(source.epoch, 1);
    });
}

test('an external Stop of the exact confirmed offer permits continued private movement', async () => {
    const { walk, state } = offeredWalk();
    const source = { ...state, epoch: 2, active: false, audience: [] };
    const request = async (_path, options) => {
        if (!options) return response(200, source);
        assert.equal(options.method, 'DELETE');
        assert.deepEqual(options.json, { generation: walk.generation, epoch: 2 });
        source.epoch++;
        return response(204);
    };
    assert.equal(await markLiveEpoch(walk, request, () => {}), undefined);
    assert.ok(walk.live.resolved);
});

for (const conflict of [false, true]) {
    test(
        (conflict ? 'Conflict' : 'Stop') + ' retires a restored replacement that never reached the server',
        async () => {
            const { walk, state } = offeredWalk();
            delete walk.live;
            const source = emptySource(state);
            const posts = [];
            const request = async (path, options) => {
                if (path === '/account/friends') return response(200, { friendships: [] });
                if (!options) return response(200, structuredClone(source));
                if (options.method === 'DELETE') {
                    assert.equal(options.json.epoch, 0);
                    source.epoch++;
                    return response(204);
                }
                posts.push(options.json.operation);
                if (posts.length === 1) return response(422, { message: 'api.error.friend_unavailable' });
                throw new Error('No server receipt');
            };
            await assert.rejects(
                requestMarkLive(walk, peer, request, () => {}),
                /unavailable/,
            );
            const restored = structuredClone(walk);
            const after = walk.live.resolved;
            await assert.rejects(
                requestMarkLive(walk, peer, request, () => {}, after),
                /No server receipt/,
            );
            await stopMarkLive(restored, request, () => {}, { conflict });
            assert.notEqual(restored.live.resolved, after);
            await assert.rejects(
                requestMarkLive(restored, peer, request, () => {}, after),
                /ended or changed/,
            );
            assert.equal(posts.length, 2);
            await assert.rejects(
                requestMarkLive(restored, peer, request, () => {}, restored.live.resolved),
                /No server receipt/,
            );
            assert.notEqual(posts[2], posts[1]);
        },
    );
}

test('abandon with no saved generation requires authoritative absence even when the audience is empty', async () => {
    const { walk, state } = offeredWalk();
    delete walk.live;
    delete walk.generation;
    let reads = 0;
    for (const status of [200, 404, 412]) {
        const request = async (_path, options) => {
            assert.equal(options, undefined);
            reads++;
            return response(status, emptySource(state));
        };
        const abandon = stopMarkLive(walk, request, () => {}, { abandon: true });
        if (status === 200) await assert.rejects(abandon, /generation/);
        else await abandon;
    }
    assert.equal(reads, 3);
});

for (const receipt of ['confirmed', 'refused', 'later consent']) {
    test('an external Stop after a lost reply checks the retired operation with ' + receipt, async () => {
        const { walk, state } = offeredWalk();
        delete walk.live.friendshipId;
        const source = { ...state, epoch: 2, active: false, audience: [] };
        if (receipt === 'later consent') source.consent_epoch++;
        const writes = [];
        const request = async (path, options) => {
            if (!options) return response(200, source);
            writes.push(options.method);
            if (path.endsWith('/requests')) {
                assert.equal(options.json.operation, walk.live.confirmation);
                assert.equal(options.json.epoch, walk.live.proof.epoch);
                assert.equal(options.json.username, walk.live.peer);
                return receipt === 'confirmed' ? response(201, { friendship_id: 42 }) : response(412);
            }
            assert.equal(options.method, 'DELETE');
            assert.deepEqual(options.json, { generation: walk.generation, epoch: 2 });
            source.epoch++;
            return response(204);
        };
        const move = () => markLiveEpoch(walk, request, () => {});
        if (receipt === 'confirmed') {
            assert.equal(await move(), undefined);
            assert.ok(walk.live.resolved);
            assert.equal(await move(), undefined);
            assert.deepEqual(writes, ['POST', 'DELETE']);
        } else {
            await assert.rejects(move());
            assert.equal(walk.live.resolved, undefined);
            assert.deepEqual(writes, receipt === 'refused' ? ['POST'] : []);
        }
    });
}

for (const outcome of ['empty', 'changed consent', 'replacement', 'active', 'unchanged', 'lost read']) {
    test('idempotent Stop verifies its authoritative successor after ' + outcome, async () => {
        const { walk, state } = offeredWalk();
        let writes = 0;
        let reads = 0;
        const request = async (_path, options) => {
            if (!options) {
                if (outcome === 'lost read' && ++reads === 2) return response(503);
                return response(200, structuredClone(state));
            }
            assert.equal(options.method, 'DELETE');
            assert.equal(options.json.epoch, 1);
            writes++;
            if (outcome !== 'active') Object.assign(state, { active: false, audience: [] });
            if (outcome !== 'unchanged') state.epoch = 4;
            if (outcome === 'changed consent') state.consent_epoch = 3;
            if (outcome === 'replacement') state.generation = 'f'.repeat(64);
            return response(204);
        };
        const stop = () => stopMarkLive(walk, request, () => {});
        if (outcome !== 'empty') {
            await assert.rejects(stop());
            assert.equal(walk.live.stopping, true);
            assert.equal(walk.live.resolved, undefined);
            if (outcome !== 'lost read') return;
        }
        await stop();
        assert.equal(walk.live.resolvedEpoch, 4);
        assert.equal(walk.live.resolvedConsentEpoch, 1);
        assert.equal(writes, 1);
        assert.equal(await markLiveEpoch(walk, request, () => {}), undefined);
    });
}

for (const reason of ['decline', 'external Stop']) {
    test('identical request retry verifies a retired operation after ' + reason, async () => {
        const { walk, state } = offeredWalk();
        delete walk.live.friendshipId;
        const source = { ...state, epoch: reason === 'decline' ? 1 : 2, active: false, audience: [] };
        const writes = [];
        const request = async (path, options) => {
            if (path === '/account/friends') return response(200, { friendships: [] });
            if (!options) return response(200, structuredClone(source));
            writes.push(options.method);
            if (path.endsWith('/requests')) {
                assert.equal(options.json.operation, walk.live.confirmation);
                assert.equal(options.json.epoch, 0);
                return response(201, { friendship_id: 42 });
            }
            assert.equal(options.method, 'DELETE');
            assert.equal(options.json.epoch, source.epoch++);
            return response(204);
        };
        const retry = () => requestMarkLive(walk, peer, request, () => {});
        assert.deepEqual(await retry(), { peer, outcome: 'withdrawn', liveOffer: 'resolved', mutation: 'confirmed' });
        await assert.rejects(retry(), /ended or changed/);
        assert.ok(walk.live.resolved);
        assert.deepEqual(writes, ['POST', 'DELETE']);
    });
}

test('idempotent Stop checks a lost operation committed and withdrawn during the DELETE', async () => {
    const { walk, state } = offeredWalk();
    delete walk.live.friendshipId;
    let source = emptySource(state);
    const writes = [];
    const request = async (path, options) => {
        if (!options) return response(200, source);
        writes.push(options.method);
        if (path.endsWith('/requests')) {
            assert.equal(options.json.operation, walk.live.confirmation);
            assert.equal(options.json.epoch, 0);
            return response(201, { friendship_id: 42 });
        }
        assert.equal(options.json.epoch, 0);
        source = { ...state, epoch: 2, active: false, audience: [] };
        return response(204);
    };
    await stopMarkLive(walk, request, () => {});
    assert.deepEqual(writes, ['DELETE', 'POST']);
    assert.equal(walk.live.resolvedEpoch, 2);
    assert.equal(walk.live.resolvedConsentEpoch, 1);
});

for (const decision of ['initial', 'replacement', 'changed consent', 'unverified decline']) {
    test('an external Stop before the first read checks the saved consent for ' + decision, async () => {
        const { walk, state } = offeredWalk();
        const source = emptySource(state);
        let after;
        if (decision === 'initial') delete walk.live;
        else {
            Object.assign(source, { epoch: 4, consent_epoch: 2 });
            after = walk.uuid;
            Object.assign(walk.live, { resolved: after, resolvedEpoch: 4, resolvedConsentEpoch: 2 });
        }
        const writes = [];
        const request = async (path, options) => {
            if (path === '/account/friends') return response(200, { friendships: [] });
            if (!options) return response(200, structuredClone(source));
            writes.push(options.method);
            if (path.endsWith('/requests')) {
                assert.equal(options.json.priorConsentEpoch, undefined);
                assert.equal(options.json.consent_epoch, undefined);
                if (writes.length === 1) throw new Error('No server receipt');
                return response(412);
            }
            assert.equal(options.method, 'DELETE');
            assert.equal(options.json.epoch, source.epoch++);
            return response(204);
        };
        await assert.rejects(
            requestMarkLive(walk, peer, request, () => {}, after),
            /No server receipt/,
        );
        assert.equal(walk.live.fence, undefined);
        source.epoch++;
        if (decision === 'changed consent') source.consent_epoch = 3;
        if (decision === 'unverified decline') source.consent_epoch = source.epoch;
        const advance = () => markLiveEpoch(walk, request, () => {});
        if (decision === 'changed consent' || decision === 'unverified decline') {
            await assert.rejects(advance());
            assert.equal(walk.live.resolved, undefined);
            assert.deepEqual(writes, decision === 'unverified decline' ? ['POST', 'POST'] : ['POST']);
            return;
        }
        assert.equal(await advance(), undefined);
        assert.equal(walk.live.resolvedEpoch, source.epoch);
        assert.equal(walk.live.resolvedConsentEpoch, source.consent_epoch);
        assert.equal(await advance(), undefined);
        await assert.rejects(requestMarkLive(walk, peer, request, () => {}, after));
        assert.deepEqual(writes, ['POST', 'DELETE']);
    });
}

for (const successor of ['empty', 'changed consent', 'active', 'replacement']) {
    test('a newer Stop after resolution checks the original source for ' + successor, async () => {
        const { walk, state } = offeredWalk();
        let source = { ...state, epoch: 2, active: false, audience: [] };
        const deletes = [];
        const request = async (_path, options) => {
            if (!options) return response(200, structuredClone(source));
            assert.equal(options.method, 'DELETE');
            deletes.push(options.json.epoch);
            source.epoch++;
            return response(204);
        };
        const stop = () => stopMarkLive(walk, request, () => {});
        await stop();
        const after = walk.live.resolved;
        source.epoch += 2;
        await assert.rejects(
            requestMarkLive(walk, peer, request, () => {}, after),
            /superseded/,
        );
        assert.deepEqual(deletes, [2]);
        assert.equal(walk.live.resolved, after);
        if (successor === 'changed consent') source.consent_epoch++;
        if (successor === 'active') source = { ...state, epoch: 5, consent_epoch: 5 };
        if (successor === 'replacement') source.generation = 'f'.repeat(64);
        if (successor !== 'empty') {
            await assert.rejects(stop());
            assert.deepEqual(deletes, [2]);
            assert.equal(walk.live.stopping, true);
            return;
        }
        await stop();
        assert.deepEqual(deletes, [2, 5]);
        assert.equal(walk.live.resolvedEpoch, 6);
        assert.equal(walk.live.resolvedConsentEpoch, 1);
        assert.notEqual(walk.live.resolved, after);
        await assert.rejects(
            requestMarkLive(walk, peer, request, () => {}, after),
            /ended or changed/,
        );
        assert.equal(await markLiveEpoch(walk, request, () => {}), undefined);
    });
}

for (const during of ['friendship read', 'expired friendship read', 'receipt replay', 'confirmation read']) {
    test('a decline during the ' + during + ' reports verified withdrawal once', async () => {
        const { walk, state } = offeredWalk();
        delete walk.live.friendshipId;
        if (during === 'expired friendship read')
            Object.assign(state, { active: false, server_ms: state.source_until_ms });
        let peerReads = 0;
        const decline = () => Object.assign(state, { active: false, audience: [] });
        const writes = [];
        const request = async (path, options) => {
            if (path === '/account/friends') {
                peerReads++;
                if (during.endsWith('friendship read') || (during === 'confirmation read' && peerReads === 2))
                    decline();
                return response(200, { friendships: state.active ? [friend(42, peer, 'pending', 'outgoing')] : [] });
            }
            if (!options) return response(200, structuredClone(state));
            writes.push(options.method);
            if (path.endsWith('/requests')) {
                assert.equal(options.json.operation, walk.live.confirmation);
                if (during === 'receipt replay') decline();
                return response(201, { friendship_id: 42 });
            }
            assert.equal(options.json.confirmation, walk.live.confirmation);
            assert.equal(options.json.epoch, state.epoch++);
            return response(204);
        };
        const retry = () => requestMarkLive(walk, peer, request, () => {});
        assert.deepEqual(await retry(), { peer, outcome: 'withdrawn', liveOffer: 'resolved', mutation: 'confirmed' });
        await assert.rejects(retry(), /ended or changed/);
        assert.equal(walk.live.resolvedEpoch, 2);
        assert.deepEqual(writes, ['POST', 'DELETE']);
    });
}
