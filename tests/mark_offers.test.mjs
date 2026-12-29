/** A live offer that is lost, declined, expired or withdrawn: Mark goes on in private, and nothing is offered twice. */
import assert from 'node:assert/strict';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { markLiveEpoch, shareMarkLive, stopMarkLive, validMarkLive } from '../bin/agent/mark-live.mjs';
import { markTestWaypoints } from './browser/mark-fixture.ts';
import { markStdio, scenario } from './support/mark-scenario.mjs';

test('a route conflict is recoverable and abandon fences the live source without changing the edited trip', async (t) => {
    const { configure, manifest, path, run, state } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const call = await markStdio(t, path('.'));
    const step = (action, options = {}) => call('mark_walk', { action, ...options });
    const started = (await step('start', { route: 'configured' })).result;
    const originalRoute = readFileSync(path('.env.mark-route'));
    const originalState = readFileSync(path('.env.mark-state'));
    const core = path('resources/wasm/turlink_core.wasm');
    renameSync(core, core + '.gone');
    try {
        assert.equal((await step('advance')).isError, true);
        assert.equal((await step('abandon', { tripId: started.tripId })).isError, true);
        assert.equal((await step('status')).result.status, 'walking');
        assert.deepEqual(readFileSync(path('.env.mark-state')), originalState);
    } finally {
        renameSync(core + '.gone', core);
    }
    writeFileSync(path('.env.mark-route'), JSON.stringify([{ lat: 61.501, lon: 8.783 }]));
    const mutationCount = state.tripRequests.filter(({ method }) => method !== 'GET').length;
    assert.equal((await step('advance')).result.conflict, 'route');
    const conflict = (await step('status')).result;
    assert.equal(conflict.status, 'conflict');
    assert.match(conflict.next, /withdraw .*live access .*clear/);
    assert.equal(state.tripRequests.filter(({ method }) => method !== 'GET').length, mutationCount + 1);
    const source = state.fixtureTrips.get(started.tripId).source;
    assert.equal(source.epoch, 1);
    assert.equal((await step('advance')).result.status, 'conflict');
    assert.equal(source.epoch, 1);
    writeFileSync(path('.env.mark-route'), originalRoute);
    assert.equal((await step('recover')).result.status, 'walking');
    assert.equal((await step('abandon', { tripId: started.tripId })).isError, true);

    const changed = state.fixtureTrips.get(started.tripId);
    changed.trip.name = 'A changed synthetic trip';
    changed.change++;
    assert.equal((await step('recover')).result.conflict, 'trip');
    const before = state.tripRequests.length;
    state.failBefore = 'DELETE live';
    assert.equal((await step('abandon', { tripId: started.tripId })).isError, true);
    assert.equal((await step('status')).result.tripId, started.tripId);
    assert.equal((await step('abandon', { tripId: started.tripId })).result.status, 'idle');
    assert.deepEqual(
        state.tripRequests
            .slice(before)
            .filter(({ method }) => method !== 'GET')
            .map(({ method, suffix }) => method + ' ' + suffix),
        ['DELETE live', 'DELETE live'],
    );
    assert.equal(changed.source.epoch, 3);
    assert.equal(state.fixtureTrips.get(started.tripId), changed);
    assert.equal(changed.trip.name, 'A changed synthetic trip');
});

test('a lost automatic finish is verified via Mark’s finish control without repeating the write', async (t) => {
    const { configure, manifest, path, run, state } = await scenario(t);
    configure();
    manifest();
    const [first] = markTestWaypoints;
    const shortLoop = markTestWaypoints.map(({ lat, lon }) => ({
        lat: first.lat + (lat - first.lat) * 0.26,
        lon: first.lon + (lon - first.lon) * 0.26,
    }));
    writeFileSync(path('.env.mark-route'), JSON.stringify(shortLoop));
    await run('ensure');
    const call = await markStdio(t, path('.'));
    const step = (action, options = {}) => call('mark_walk', { action, ...options });
    const started = (await step('start', { route: 'configured', atPercent: 99 })).result;
    await new Promise((done) => setTimeout(done, Math.max(0, Date.parse(started.nextDueAt) - Date.now())));
    state.failAfter = 'PATCH unshared';
    assert.equal((await step('advance')).isError, true);
    const saved = state.fixtureTrips.get(started.tripId);
    assert.equal(saved.trip.ended_at_ms, saved.points.at(-1).t);
    const status = (await step('status')).result;
    assert.equal(status.status, 'finishing');
    assert.match(status.next, /finish/);
    assert.equal((await step('advance')).isError, true);
    const before = state.tripRequests.length;
    const recovered = (await step('finish')).result;
    assert.equal(recovered.status, 'finished');
    assert.equal(recovered.tripId, started.tripId);
    assert.equal(recovered.progressPercent, 100);
    assert.deepEqual(
        state.tripRequests.slice(before).map(({ method }) => method),
        ['GET'],
    );
});

test('abandon releases only the original reservation when the trip generation changed', async (t) => {
    const { configure, manifest, path, run, state } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const call = await markStdio(t, path('.'));
    const step = (action, options = {}) => call('mark_walk', { action, ...options });
    const { tripId } = (await step('start', { route: 'configured' })).result;
    const replacement = state.fixtureTrips.get(tripId);
    replacement.reincarnated = 'replacement';
    const before = state.tripRequests.length;
    assert.equal((await step('recover')).result.conflict, 'trip');
    assert.equal((await step('abandon', { tripId })).result.status, 'idle');
    assert.ok(state.tripRequests.slice(before).every(({ method }) => method === 'GET'));
    assert.equal(replacement.source.epoch, 0);
    assert.equal(state.fixtureTrips.get(tripId), replacement);
});

for (const expiry of ['lease', 'grant']) {
    test('publication expiry at the ' + expiry + ' deadline leaves the next fix private', async (t) => {
        const { configure, manifest, path, run, state } = await scenario(t);
        configure();
        manifest();
        await run('ensure');
        state.livePeer = 'walk_peer';
        const call = await markStdio(t, path('.'));
        const step = (action, options = {}) => call('mark_walk', { action, ...options });
        const started = (await step('start', { route: 'configured' })).result;
        const offer = { action: 'request-live', peer: state.livePeer, liveTripId: started.tripId };
        assert.equal((await call('dev_friend', offer)).result.liveOffer, 'confirmed');
        const source = state.fixtureTrips.get(started.tripId).source;
        state.liveNow = expiry === 'lease' ? source.until : source.grantUntil;
        if (expiry === 'grant') source.until = source.grantUntil + 30_000;
        await new Promise((done) => setTimeout(done, Math.max(0, Date.parse(started.nextDueAt) - Date.now())));
        const next = (await step('advance')).result;
        assert.equal(next.liveSharing, 'resolved');
        assert.ok(next.acknowledgedFixes > started.acknowledgedFixes);
        assert.equal(source.lastUploadEpoch, undefined);
        assert.equal(source.pair, undefined);
        assert.equal(source.pulse, 0);
        delete state.livePair;
        assert.equal((await call('dev_friend', offer)).isError, true);
        assert.equal(state.liveRequests.length, 1);
    });
}

test('abandon retains a restored creating reservation until the live source is absent', async (t) => {
    const { configure, manifest, path, origin, run, state } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const call = await markStdio(t, path('.'));
    const step = (action, options = {}) => call('mark_walk', { action, ...options });
    state.failAfter = 'PUT';
    assert.equal((await step('start', { route: 'configured' })).isError, true);
    const file = path('.env.mark-state');
    const snapshot = readFileSync(file);
    const creating = JSON.parse(snapshot)[origin].walk;
    assert.equal(creating.phase, 'creating');
    assert.equal(creating.generation, undefined);
    assert.ok(creating.liveSecret);
    const { tripId } = (await step('start', { route: 'configured' })).result;
    assert.equal(tripId, creating.uuid);
    state.livePeer = 'walk_peer';
    const offer = await call('dev_friend', { action: 'request-live', peer: state.livePeer, liveTripId: tripId });
    assert.equal(offer.result.liveOffer, 'confirmed');
    writeFileSync(file, snapshot);
    const before = state.tripRequests.length;
    assert.equal((await step('abandon', { tripId })).isError, true);
    assert.equal((await step('status')).result.tripId, tripId);
    assert.equal(state.fixtureTrips.get(tripId).source.pair.id, 42);
    assert.ok(state.tripRequests.slice(before).every(({ method }) => method === 'GET'));
    assert.ok(state.tripRequests.slice(before).some(({ suffix }) => suffix === 'live'));
    state.fixtureTrips.delete(tripId);
    assert.equal((await step('abandon', { tripId })).result.status, 'idle');
});

test('external Stop after a lost request reply lets Mark move privately and finish', async (t) => {
    const { configure, manifest, path, run, state } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const call = await markStdio(t, path('.'));
    const step = (action, options = {}) => call('mark_walk', { action, ...options });
    const started = (await step('start', { route: 'configured' })).result;
    const { tripId } = started;
    state.livePeer = 'walk_peer';
    state.failAfter = 'POST live/requests';
    const lost = await call('dev_friend', { action: 'request-live', peer: state.livePeer, liveTripId: tripId });
    assert.equal(lost.isError, true);
    const { source } = state.fixtureTrips.get(tripId);
    assert.equal(source.pair.id, 42);
    delete source.pair;
    delete source.until;
    delete source.grantUntil;
    source.epoch++;
    await new Promise((done) => setTimeout(done, Math.max(0, Date.parse(started.nextDueAt) - Date.now())));
    const moved = (await step('advance')).result;
    assert.equal(moved.liveSharing, 'resolved');
    assert.ok(moved.acknowledgedFixes > started.acknowledgedFixes);
    assert.equal(source.lastUploadEpoch, undefined);
    assert.equal(source.pair, undefined);
    assert.equal(source.pulse, 0);
    assert.equal(state.liveRequests.length, 2);
    assert.ok(JSON.stringify(state.liveRequests[0]) === JSON.stringify(state.liveRequests[1]));
    assert.equal((await step('finish')).result.status, 'finished');
});

test('recover reconciles an intact creating trip after a route conflict before withdrawing', async (t) => {
    const { configure, manifest, path, run, state } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const call = await markStdio(t, path('.'));
    const step = (action, options = {}) => call('mark_walk', { action, ...options });
    const route = path('.env.mark-route');
    const original = readFileSync(route);
    state.failAfter = 'PUT';
    assert.equal((await step('start', { route: 'configured' })).isError, true);
    const { tripId } = (await step('status')).result;
    const trip = state.fixtureTrips.get(tripId);
    assert.equal(trip.points.length, 0);
    writeFileSync(route, JSON.stringify([{ lat: 61.501, lon: 8.783 }]));
    assert.equal((await step('advance')).isError, true);
    assert.equal((await step('status')).result.conflict, 'route');
    assert.equal((await step('abandon', { tripId })).isError, true);
    writeFileSync(route, original);
    const before = state.tripRequests.length;
    trip.shared = true;
    assert.equal((await step('recover')).isError, true);
    assert.ok(state.tripRequests.slice(before).every(({ method }) => method === 'GET'));
    trip.shared = false;
    const recovered = (await step('recover')).result;
    assert.equal(recovered.status, 'walking');
    assert.equal(recovered.tripId, tripId);
    assert.equal(recovered.acknowledgedFixes, 0);
    assert.equal(trip.source.epoch, 1);
    assert.deepEqual(
        state.tripRequests
            .slice(before)
            .filter(({ method }) => method !== 'GET')
            .map(({ method, suffix }) => method + ' ' + suffix),
        ['DELETE live'],
    );
    assert.ok((await step('advance')).result.acknowledgedFixes > 0);
    assert.equal((await step('finish')).result.status, 'finished');
});

test('idempotent Stop follows concurrent empty withdrawals and still permits private finish', async (t) => {
    const { configure, manifest, path, run, state } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const call = await markStdio(t, path('.'));
    const step = (action, options = {}) => call('mark_walk', { action, ...options });
    const { tripId } = (await step('start', { route: 'configured' })).result;
    state.livePeer = 'walk_peer';
    const offer = await call('dev_friend', { action: 'request-live', peer: state.livePeer, liveTripId: tripId });
    assert.equal(offer.result.liveOffer, 'confirmed');
    state.concurrentEmptyStops = 2;
    const stopped = (await step('stop-sharing', { tripId })).result;
    assert.equal(stopped.liveSharing, 'resolved');
    const { source } = state.fixtureTrips.get(tripId);
    assert.equal(source.epoch, 3);
    assert.equal(source.pair, undefined);
    assert.equal((await step('finish')).result.status, 'finished');
    assert.equal(source.epoch, 4);
    assert.equal(source.lastUploadEpoch, undefined);
});

for (const reason of [
    'external Stop',
    'decline',
    'decline during receipt replay',
    'decline during expired preflight',
]) {
    test('an identical lost request retry reports verified withdrawal after ' + reason, async (t) => {
        const { configure, manifest, path, run, state } = await scenario(t);
        configure();
        manifest();
        await run('ensure');
        const call = await markStdio(t, path('.'));
        const step = (action, options = {}) => call('mark_walk', { action, ...options });
        const { tripId } = (await step('start', { route: 'configured' })).result;
        state.livePeer = 'walk_peer';
        state.failAfter = 'POST live/requests';
        const send = () => call('dev_friend', { action: 'request-live', peer: state.livePeer, liveTripId: tripId });
        assert.equal((await send()).result.mutation, 'indeterminate');
        const { source } = state.fixtureTrips.get(tripId);
        if (reason === 'decline during receipt replay') state.declineOnReceipt = true;
        else if (reason === 'decline during expired preflight') {
            state.liveNow = source.until;
            state.declineOnFriendRead = source;
        } else {
            delete source.pair;
            if (reason === 'decline') delete state.livePair;
            else source.epoch++;
        }
        const verified = await send();
        assert.ok(!verified.isError);
        assert.equal(verified.result.status, 'ready');
        assert.equal(verified.result.outcome, 'withdrawn');
        assert.equal(verified.result.liveOffer, 'resolved');
        assert.equal(verified.result.mutation, 'confirmed');
        assert.equal((await step('status')).result.liveSharing, 'resolved');
        assert.equal((await send()).isError, true);
        assert.equal(state.liveRequests.length, 2);
        assert.equal(source.pair, undefined);
        assert.equal(source.pulse, 0);
        assert.equal((await step('finish')).result.status, 'finished');
    });
}

test('external Stop before any receipt preserves private movement and finish after an unsent replacement', async (t) => {
    const { configure, manifest, path, run, state } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const call = await markStdio(t, path('.'));
    const step = (action, options = {}) => call('mark_walk', { action, ...options });
    const started = (await step('start', { route: 'configured' })).result;
    const { tripId } = started;
    state.livePeer = 'walk_peer';
    const offer = { peer: state.livePeer, liveTripId: tripId };
    assert.equal((await call('dev_friend', { action: 'request-live', ...offer })).result.liveOffer, 'confirmed');
    const { source } = state.fixtureTrips.get(tripId);
    const { after } = (await step('stop-sharing', { tripId })).result;
    assert.equal(source.consent_epoch, 1);
    delete state.livePair;
    state.failBefore = 'POST live/requests';
    const replace = () => call('dev_friend', { action: 'reoffer-live', ...offer, after });
    assert.equal((await replace()).isError, true);
    assert.equal((await step('status')).result.liveSharing, 'unverified');
    source.epoch++;
    await new Promise((done) => setTimeout(done, Math.max(0, Date.parse(started.nextDueAt) - Date.now())));
    const moved = (await step('advance')).result;
    assert.equal(moved.liveSharing, 'resolved');
    assert.ok(moved.acknowledgedFixes > started.acknowledgedFixes);
    assert.notEqual(moved.after, after);
    assert.equal((await replace()).isError, true);
    assert.equal(state.liveRequests.length, 1);
    assert.equal(source.lastUploadEpoch, undefined);
    assert.equal(source.pair, undefined);
    assert.equal(source.pulse, 0);
    assert.equal((await step('finish')).result.status, 'finished');
});

test('a newer Stop after resolution preserves private movement and finish but retires the old after', async (t) => {
    const { configure, manifest, path, run, state } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const call = await markStdio(t, path('.'));
    const step = (action, options = {}) => call('mark_walk', { action, ...options });
    const started = (await step('start', { route: 'configured' })).result;
    const { tripId } = started;
    state.livePeer = 'walk_peer';
    const offer = { peer: state.livePeer, liveTripId: tripId };
    assert.equal((await call('dev_friend', { action: 'request-live', ...offer })).result.liveOffer, 'confirmed');
    const { source } = state.fixtureTrips.get(tripId);
    const { after } = (await step('stop-sharing', { tripId })).result;
    delete state.livePair;
    source.epoch++;
    assert.equal((await call('dev_friend', { action: 'reoffer-live', ...offer, after })).isError, true);
    assert.equal(state.liveRequests.length, 1);
    assert.equal((await step('status')).result.after, after);
    const stopped = (await step('stop-sharing', { tripId })).result;
    assert.equal(stopped.liveSharing, 'resolved');
    assert.notEqual(stopped.after, after);
    assert.equal((await call('dev_friend', { action: 'reoffer-live', ...offer, after })).isError, true);
    await new Promise((done) => setTimeout(done, Math.max(0, Date.parse(started.nextDueAt) - Date.now())));
    const moved = (await step('advance')).result;
    assert.ok(moved.acknowledgedFixes > started.acknowledgedFixes);
    assert.equal(source.lastUploadEpoch, undefined);
    assert.equal(source.pair, undefined);
    source.epoch++;
    assert.equal((await step('finish')).result.status, 'finished');
    assert.equal(state.liveRequests.length, 1);
});

for (const committed of [false, true]) {
    test(`Stop fences the right audience after a lost replacement (committed: ${committed})`, async () => {
        const walk = { generation: 'a'.repeat(64), revision: 'b'.repeat(64), nextSeq: 303, liveSecret: 'c'.repeat(43) };
        const data = {
            generation: walk.generation,
            version: 'd'.repeat(64),
            active: false,
            audience: [],
            pulse: 0,
            server_ms: 1000,
            source_until_ms: 60000,
            grant_until_ms: 60000,
            epoch: 0,
            consent_epoch: 0,
        };
        let confirmation;
        const save = () => assert.equal(validMarkLive(walk), true);
        const request = async (_path, { method, json } = {}) => {
            if (!method) return { status: 200, data: structuredClone(data) };
            assert.equal(json.epoch, data.epoch);
            if (method === 'DELETE') {
                assert.equal(json.confirmation, confirmation);
                data.epoch++;
                data.active = false;
                data.audience = [];
                return { status: 204 };
            }
            assert.equal(method, 'PUT');
            assert.equal(json.mode, 'all');
            assert.equal(json.eligible, '0-302');
            assert.equal(json.share_from_start, true);
            const replacement = data.active;
            if (!replacement || committed) {
                data.active = true;
                data.consent_epoch = ++data.epoch;
                data.audience = json.friends.map((id) => ({ id, state: 'accepted' }));
                confirmation = json.confirmation;
            }
            if (replacement) throw new Error('lost reply');
            return { status: 200 };
        };
        await shareMarkLive(walk, [4, 7], request, save);
        data.audience.shift();
        assert.equal(await markLiveEpoch(walk, request, save), 1);
        if (!committed) {
            // A last friendship ending removes its grant without an explicit Stop.
            data.audience = [];
            data.active = false;
            assert.equal(await markLiveEpoch(walk, request, save), undefined);
            assert.equal(walk.live.resolved, undefined);
            await shareMarkLive(walk, [8], request, save);
        }
        await assert.rejects(shareMarkLive(walk, [committed ? 7 : 8, 9], request, save), /lost reply/);
        assert.equal(await stopMarkLive(walk, request, save), true);
        assert.equal(data.active, false);
        assert.equal(await markLiveEpoch(walk, request, save), undefined);
    });
}
