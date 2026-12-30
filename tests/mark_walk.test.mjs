/** Mark on a GPS route: his fixes, a live offer’s life and the finish. */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { installNamedMarkTestRoute } from './browser/mark-fixture.ts';
import { markStdio, scenario } from './support/mark-scenario.mjs';

test('Mark’s GPS walk seeds halfway, recovers an upload, advances after a pause and finishes once', async (t) => {
    const { configure, manifest, run, state, path, origin } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const call = await markStdio(t, path('.'));
    const step = (action, options = {}) => call('mark_walk', { action, ...options });
    const before = state.fixtureTrips.size;
    const catalog = (await step('routes')).result;
    assert.equal(catalog.defaultRoute, 'trollstien');
    assert.ok(catalog.routes.includes('configured'));

    // Lose the write response after storing the prefix, then retry exactly the same start.
    state.failAfter = 'POST unshared/points';
    const start = { route: 'configured', atPercent: 50 };
    assert.equal((await step('start', start)).isError, true);
    const pending = (await step('status')).result;
    assert.equal(pending.pending, true);
    assert.equal(pending.progressPercent, 0);
    assert.equal(pending.intendedProgressPercent, 50);
    const saved = state.fixtureTrips.get(pending.tripId);
    const originalCount = saved.points.length;
    assert.ok(originalCount > 2);
    const retried = await step('start', start);
    const seeded = retried.result;
    assert.equal(seeded.status, 'walking', retried.text);
    assert.equal(seeded.tripId, pending.tripId);
    assert.equal(seeded.acknowledgedFixes, originalCount);
    assert.equal(seeded.progressPercent, 50);
    assert.equal(saved.points.at(-1).t <= Date.now(), true);
    assert.equal(saved.trip.ended_at_ms, undefined);
    assert.equal(state.fixtureTrips.size, before + 1);
    assert.equal((await step('start', { route: 'configured', atPercent: 20 })).isError, true);

    assert.equal((await step('pause')).result.status, 'paused');
    assert.equal((await step('advance')).result.acknowledgedFixes, originalCount);
    const beforeResume = state.tripRequests.length;
    const resumed = (await step('resume')).result;
    assert.deepEqual(
        state.tripRequests.slice(beforeResume).map(({ method }) => method),
        ['GET'],
    );
    await new Promise((done) => setTimeout(done, Math.max(0, Date.parse(resumed.nextDueAt) - Date.now())));
    const beforeTick = state.tripRequests.length;
    const advanced = (await step('advance')).result;
    assert.deepEqual(
        state.tripRequests.slice(beforeTick).map(({ method }) => method),
        ['POST'],
    );
    assert.ok(advanced.acknowledgedFixes > originalCount);
    assert.equal(saved.points[originalCount].new_segment, true);
    assert.equal(saved.points[originalCount].seq, originalCount);
    const expected = saved.points.length;
    assert.equal((await step('advance', { toPercent: 50 })).result.acknowledgedFixes, expected);
    // The one supported reservation sits beside the three original fixtures.
    const entries = JSON.parse(readFileSync(path('.env.mark-state'), 'utf8'));
    assert.equal(Object.keys(entries[origin].fixtures).length, 3);
    assert.equal(entries[origin].walk.uuid, pending.tripId);
    assert.equal((await run('status')).status, 'ready');

    state.failAfter = 'PATCH unshared';
    assert.equal((await step('finish')).isError, true);
    assert.equal((await step('status')).result.status, 'finishing');
    const ended = (await step('finish')).result;
    assert.equal(ended.status, 'finished');
    assert.equal(ended.acknowledgedFixes, expected);
    assert.equal(saved.trip.ended_at_ms, saved.points.at(-1).t);
    assert.equal((await step('finish')).result.tripId, ended.tripId);
    configure(origin, 'production');
    assert.equal((await step('start', start)).isError, true);
    assert.equal(state.fixtureTrips.size, before + 1);
});

for (const action of ['finish', 'advance']) {
    test(
        'Mark records Stop before ' + (action === 'finish' ? 'pending upload recovery' : 'automatic finish'),
        async (t) => {
            const { configure, manifest, path, run, state, origin } = await scenario(t);
            configure();
            manifest();
            await run('ensure');
            state.livePeer = 'walk_peer';
            const call = await markStdio(t, path('.'));
            const step = (action, options = {}) => call('mark_walk', { action, ...options });
            // Every assertion carries the tool's own words: a failure that comes of a busy machine does not repeat.
            const started = await step('start', { route: 'configured' });
            const { tripId } = started.result;
            const file = path('.env.mark-state');
            const offered = await call('dev_friend', {
                action: 'request-live',
                peer: state.livePeer,
                liveTripId: tripId,
            });
            assert.equal(offered.result.liveOffer, 'confirmed', `${started.text}\n${offered.text}`);
            const saved = JSON.parse(readFileSync(file, 'utf8'));
            const walk = saved[origin].walk;
            const source = state.fixtureTrips.get(tripId).source;
            state.liveNow = source.until - 30_000;
            if (action === 'finish') walk.pendingThrough = walk.nextSeq--;
            else for (const leg of walk.legs) leg.at -= 3_600_000;
            writeFileSync(file, JSON.stringify(saved));
            state.failBefore = 'DELETE live';
            const before = state.tripRequests.length;
            const stopped = await step(action);
            assert.equal(stopped.isError, true, stopped.text);
            const status = await step('status');
            assert.equal(status.result.liveSharing, 'stopping', `${stopped.text}\n${status.text}`);
            assert.equal(source.pulse, 0);
            assert.deepEqual(
                state.tripRequests.slice(before).map(({ method, suffix }) => method + ' ' + suffix),
                ['GET live', 'DELETE live'],
                stopped.text,
            );
            const resolved = await step('stop-sharing', { tripId });
            assert.equal(resolved.result.liveSharing, 'resolved', resolved.text);
            assert.equal(source.pair, undefined);
        },
    );
}

test('finish guards restored pre-offer and resolved snapshots before prefix recovery or automatic completion', async (t) => {
    const { configure, manifest, path, run, state, origin } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    state.livePeer = 'walk_peer';
    const call = await markStdio(t, path('.'));
    const step = (action, options = {}) => call('mark_walk', { action, ...options });
    const { tripId } = (await step('start', { route: 'configured' })).result;
    const file = path('.env.mark-state');
    const before = JSON.parse(readFileSync(file, 'utf8'));
    const offer = { action: 'request-live', peer: state.livePeer, liveTripId: tripId };
    await call('dev_friend', { ...offer, peer: 'missing_peer' });
    const refused = JSON.parse(readFileSync(file, 'utf8'));
    const after = refused[origin].walk.live.resolved;
    assert.equal((await call('dev_friend', { ...offer, action: 'reoffer-live', after })).result.liveOffer, 'confirmed');
    const source = state.fixtureTrips.get(tripId).source;
    const pending = before[origin].walk;
    pending.pendingThrough = pending.nextSeq--;
    for (const leg of refused[origin].walk.legs) leg.at -= 3_600_000;
    for (const [action, snapshot] of [
        ['finish', before],
        ['advance', refused],
    ]) {
        writeFileSync(file, JSON.stringify(snapshot));
        const count = state.tripRequests.length;
        assert.equal((await step(action)).isError, true);
        assert.deepEqual(
            state.tripRequests.slice(count).map(({ method, suffix }) => method + ' ' + suffix),
            ['GET live'],
        );
        assert.equal(source.pair.id, 42);
        assert.equal(source.pulse, 0);
    }
});

test('Mark retries only the exact uncertain offer, renews and fences Stop or guarded finish', async (t) => {
    const { configure, manifest, path, run, state } = await scenario(t);
    configure();
    manifest();
    installNamedMarkTestRoute(path('.'));
    await run('ensure');
    state.livePeer = 'walk_peer';
    const call = await markStdio(t, path('.'));
    const step = (action, options = {}) => call('mark_walk', { action, ...options });
    const started = (await step('start')).result;
    assert.equal(started.status, 'walking');
    const trip = state.fixtureTrips.get(started.tripId);
    assert.equal(trip.source.prefix, started.acknowledgedFixes);
    const offer = { action: 'request-live', peer: state.livePeer, liveTripId: started.tripId };
    const send = (input) => call('dev_friend', { ...offer, ...input });
    assert.equal((await send({ liveTripId: '42c6bdfd-09c8-4fe7-89de-6c45bedc8036' })).isError, true);
    assert.equal(state.liveRequests, undefined);
    assert.equal((await send({ peer: 'missing_peer' })).isError, true);
    assert.equal(trip.source.pair, undefined);
    const refused = (await step('status')).result;
    assert.equal(refused.liveSharing, 'resolved');
    state.failAfter = 'DELETE live';
    assert.equal((await step('stop-sharing', { tripId: started.tripId })).isError, true);
    const interrupted = (await step('status')).result;
    assert.equal(interrupted.liveSharing, 'stopping');
    assert.equal(interrupted.after, undefined);
    const fenced = trip.source.epoch;
    const { after } = (await step('stop-sharing', { tripId: started.tripId })).result;
    assert.notEqual(after, refused.after);
    assert.equal((await send({ action: 'reoffer-live', after: refused.after })).isError, true);
    assert.equal(trip.source.epoch, fenced);
    assert.equal((await send()).isError, true);
    assert.equal(state.liveRequests.length, 1);
    Object.assign(offer, { action: 'reoffer-live', after });
    state.failAfter = 'POST live/requests';
    const lost = await send();
    assert.equal(lost.isError, true);
    assert.equal(trip.source.pair.state, 'pending');
    const accepted = await send();
    assert.equal(accepted.result.liveOffer, 'confirmed');
    assert.ok(
        JSON.stringify(state.liveRequests.at(-1)) === JSON.stringify(state.liveRequests.at(-2)),
        'offer retry changed',
    );
    assert.doesNotMatch(JSON.stringify([started, lost, accepted]), new RegExp(trip.source.secret));
    assert.doesNotMatch(JSON.stringify(accepted), /live_secret|eligible|confirmation|latitude|longitude/);
    const writes = state.liveRequests.length;
    assert.equal((await send({ peer: 'other_peer' })).isError, true);
    assert.equal(state.liveRequests.length, writes);

    state.livePair.state = 'accepted';
    state.liveNow = trip.source.until - 30_000;
    state.failAfter = 'POST live/lease';
    assert.equal((await step('advance')).isError, true);
    assert.equal(trip.source.pulse, 1);
    assert.equal((await step('advance')).result.liveSharing, 'saved');
    assert.equal(trip.source.pulse, 1);
    assert.equal((await step('stop-sharing', { tripId: '42c6bdfd-09c8-4fe7-89de-6c45bedc8036' })).isError, true);
    assert.equal(trip.source.pair.id, state.livePair.id);
    state.failAfter = 'DELETE live';
    assert.equal((await step('stop-sharing', { tripId: started.tripId })).isError, true);
    assert.equal((await step('status')).result.liveSharing, 'stopping');
    assert.equal((await step('stop-sharing', { tripId: started.tripId })).result.liveSharing, 'resolved');
    assert.equal(trip.source.pair, undefined);
    assert.equal(state.livePair.state, 'accepted');
    delete state.livePair;
    assert.equal((await send()).isError, true);
    assert.equal(state.liveRequests.length, writes);
    offer.after = (await step('status')).result.after;
    state.failAfter = 'POST live/requests';
    assert.equal((await send()).isError, true);
    assert.equal((await step('advance')).result.liveSharing, 'saved');
    const recovered = state.liveRequests.length;
    delete state.livePair;
    delete trip.source.pair;
    assert.equal((await step('status')).result.liveSharing, 'saved');
    assert.equal((await step('advance')).result.liveSharing, 'resolved');
    assert.equal((await send()).isError, true);
    assert.equal(state.liveRequests.length, recovered);
    offer.after = (await step('status')).result.after;
    assert.equal((await send()).result.liveOffer, 'confirmed');
    state.failAfter = 'PATCH unshared';
    assert.equal((await step('finish')).isError, true);
    assert.equal(trip.source.pair, undefined);
    assert.equal((await step('finish')).result.status, 'finished');
    assert.equal((await send()).isError, true);
});

test('a substituted Mark route revokes the offer and cannot add access after recovery', async (t) => {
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
    const original = readFileSync(path('.env.mark-route'));
    writeFileSync(path('.env.mark-route'), JSON.stringify([{ lat: 61.501, lon: 8.783 }]));
    assert.equal((await step('advance')).result.conflict, 'route');
    assert.equal(state.fixtureTrips.get(started.tripId).source.pair, undefined);
    assert.equal((await call('dev_friend', offer)).isError, true);
    assert.equal(state.liveRequests.length, 1);
    writeFileSync(path('.env.mark-route'), original);
    assert.equal((await step('recover')).result.status, 'walking');
    assert.equal((await call('dev_friend', offer)).isError, true);
    assert.equal(state.liveRequests.length, 1);
    const saved = state.fixtureTrips.get(started.tripId);
    assert.equal(saved.trip.ended_at_ms, undefined);
    assert.equal(saved.points.length, started.acknowledgedFixes);
});

test('a walk on an example that has been removed can be shown, abandoned and followed by a new one', async (t) => {
    const { configure, manifest, path, run } = await scenario(t);
    configure();
    manifest();
    installNamedMarkTestRoute(path('.'));
    await run('ensure');
    const call = await markStdio(t, path('.'));
    const step = (action, options = {}) => call('mark_walk', { action, ...options });
    const saveRoute = (route) => {
        const file = path('.env.mark-state');
        const state = readFileSync(file, 'utf8');
        assert.match(state, /"route":\s*"trollstien"/);
        writeFileSync(file, state.replace(/"route":(\s*)"trollstien"/, `"route":$1${JSON.stringify(route)}`));
    };

    const { tripId } = (await step('start', { route: 'trollstien' })).result;
    saveRoute('removed');
    assert.equal((await step('status')).result.route, 'removed');
    assert.equal((await step('advance')).result.conflict, 'route');
    assert.equal((await step('recover')).result.conflict, 'route');
    assert.equal((await step('abandon', { tripId })).result.abandonedTripId, tripId);

    // One that is finished stands in nobody's way.
    await step('start', { route: 'trollstien' });
    assert.equal((await step('finish')).result.status, 'finished');
    saveRoute('removed');
    assert.equal((await step('status')).result.status, 'finished');
    assert.equal((await step('start', { route: 'trollstien' })).result.status, 'walking');

    // The state is still refused when the route is no name at all.
    saveRoute(['removed']);
    assert.match((await step('status')).result.error, /Could not read Mark’s saved state/);
});

test('the live CLI refuses replay assets before opening an account session', async (t) => {
    const { configure, manifest, path, run, command, requests, state } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const call = await markStdio(t, path('.'));
    const { tripId } = (await call('mark_walk', { action: 'start', route: 'configured' })).result;
    const file = path('public/build/manifest.json');
    const preview = JSON.parse(readFileSync(file, 'utf8'));
    preview['resources/js/mark/replay.ts'] = { file: 'assets/preview.js' };
    writeFileSync(file, JSON.stringify(preview));
    const before = requests.length;
    await assert.rejects(command('request-live', '--peer=walk_peer', '--live-trip-id=' + tripId), /ordinary map/);
    assert.deepEqual(requests.slice(before), ['/rediger-kart', '/account/me']);
    assert.equal(state.liveRequests, undefined);
});
