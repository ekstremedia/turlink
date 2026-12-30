/** The foreground driver that moves Mark: how it starts, waits and hands the walk over. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { driverPatience } from '../bin/agent/dev-friend.mjs';
import { agentDockerEnvironment } from './browser/agent-workspace.ts';
import { installNamedMarkTestRoute } from './browser/mark-fixture.ts';
import { markStdio, markWithRoute, scenario, stopsCleanly, walkDriver } from './support/mark-scenario.mjs';

test('an overdue driver leaves a waiting command time to take the state before the next step', () => {
    const due = '2026-01-01T12:00:00Z';
    const at = Date.parse(due);
    const gap = driverPatience.untilStep(due, at + 5_000);
    assert.ok(gap > driverPatience.statePoll, 'a command that just missed the lock must get another turn');
    assert.equal(driverPatience.untilStep(due, at), gap);
    assert.equal(driverPatience.untilStep(due, at - 1), gap);
    assert.equal(driverPatience.untilStep(undefined, at), gap);
    assert.equal(driverPatience.untilStep(due, at - 5_000), 5_000);
});

test('the driver outwaits another command that holds Mark’s state, and still pauses when stopped', async (t) => {
    const { path, saved, origin } = await markWithRoute(t);
    const driver = await walkDriver(
        t,
        path('.'),
        '--route=trollstien',
        `--parent=${process.pid}`,
        `--origin=${origin}`,
    );
    const started = await driver.next();
    const lock = path('.env.mark-state.lock');
    const pause = (ms) => new Promise((release) => setTimeout(release, ms));
    /** Take the state as another command does, between two of the driver's steps. */
    const hold = async () => {
        for (;;) {
            try {
                return writeFileSync(lock, String(process.pid), { mode: 0o600, flag: 'wx' });
            } catch (error) {
                if (error.code !== 'EEXIST') throw error;
                await pause(20);
            }
        }
    };
    // Over the next step, for longer than "Stop sharing" takes with its sign-in and its checks.
    await hold();
    await pause(Math.max(0, Date.parse(started.nextDueAt) - Date.now()) + 4000);
    rmSync(lock);
    const tick = await driver.next();
    assert.deepEqual([tick.status, tick.tripId], ['walking', started.tripId]);
    assert.ok(tick.acknowledgedFixes > started.acknowledgedFixes);

    // Stopped while the state is held, for longer than it waits to pause in the ordinary way.
    await hold();
    driver.terminate();
    await pause(6500);
    rmSync(lock);
    let last = await driver.next();
    while (last.status === 'walking') last = await driver.next();
    assert.equal(last.status, 'paused');
    assert.equal((await driver.finished()).code, 0);
    assert.equal(saved().state, 'paused');
});

test('a busy machine does not fail Mark’s actions: lsof and the app may stall for seconds', async (t) => {
    let slow = false;
    const { configure, manifest, path, run, state } = await scenario(t, {
        async respond(req) {
            if (slow && req.method === 'POST' && req.url.endsWith('/live/requests')) {
                slow = false;
                await new Promise((release) => setTimeout(release, 6000));
            }
            return false;
        },
    });
    configure();
    manifest();
    await run('ensure');
    state.livePeer = 'walk_peer';
    // One `lsof` takes six seconds, as on a busy Mac: that is no reason to refuse a healthy app. Linux reads `/proc`.
    writeFileSync(
        path('bin/lsof'),
        '#!/bin/sh\nif [ -f stall ]; then rm stall; sleep 6; fi\nPATH=/usr/sbin:/usr/bin:/bin exec lsof "$@"\n',
        { mode: 0o700 },
    );
    const call = await markStdio(t, path('.'));
    writeFileSync(path('stall'), '');
    const started = await call('mark_walk', { action: 'start', route: 'configured' });
    assert.equal(started.result.status, 'walking', started.text);
    slow = true;
    const offered = await call('dev_friend', {
        action: 'request-live',
        peer: state.livePeer,
        liveTripId: started.result.tripId,
    });
    assert.equal(offered.result.liveOffer, 'confirmed', offered.text);
    if (process.platform === 'darwin') assert.equal(existsSync(path('stall')), false);
});

test('a driver that fails or is stopped pauses only a walk it started or resumed itself', async (t) => {
    const { path, saved, origin, state } = await markWithRoute(t);
    const panel = [`--parent=${process.pid}`, `--origin=${origin}`];
    const call = await markStdio(t, path('.'));
    await call('mark_walk', { action: 'start', route: 'trollstien' });

    // The panel is refused a start over a walk someone else moves.
    const refused = await walkDriver(t, path('.'), '--route=trollstien', '--at-percent=10', ...panel);
    const reply = await refused.next();
    assert.match(reply.error ?? JSON.stringify(reply), /already has an active walk/);
    assert.equal((await refused.finished()).code, 1);
    assert.equal(saved().state, 'walking');

    // A walk this driver started is still paused when it fails at once.
    await call('mark_walk', { action: 'finish' });
    state.failBefore = 'PUT';
    const failing = await walkDriver(t, path('.'), '--route=trollstien', ...panel);
    assert.equal((await failing.next()).status, 'paused');
    assert.ok((await failing.next()).error);
    assert.equal((await failing.finished()).code, 1);
    assert.equal(saved().state, 'paused');
});

test('a driver stopped before it took the walk over leaves it as it was', async (t) => {
    const { path, saved } = await markWithRoute(t);
    const call = await markStdio(t, path('.'));
    await call('mark_walk', { action: 'start', route: 'trollstien' });

    // Ctrl-C while the driver still waits for Mark's state.
    const lock = path('.env.mark-state.lock');
    writeFileSync(lock, String(process.pid), { mode: 0o600 });
    const waiting = await walkDriver(t, path('.'));
    const until = Date.now() + 5000;
    while (!existsSync(path('.env.mark-state.walk.lock'))) {
        assert.ok(Date.now() < until, 'the driver never took its lock');
        await new Promise((release) => setTimeout(release, 20));
    }
    await new Promise((release) => setTimeout(release, 300));
    waiting.stop();
    await new Promise((release) => setTimeout(release, 500));
    rmSync(lock);
    assert.equal((await waiting.finished()).code, 0);
    assert.equal(saved().state, 'walking');
});

test('a driver whose server is killed stops by itself and pauses the walk', async (t) => {
    const { path, saved, origin } = await markWithRoute(t);
    const cwd = path('.');
    // The shell stands in for the server: the driver is its child, told its process id.
    const server = spawn(
        'sh',
        [
            '-c',
            '"$0" bin/agent/mark-walk-cli.mjs run --route=trollstien --parent=$$ --origin="$1" & wait',
            process.execPath,
            origin,
        ],
        { cwd, env: { ...process.env, ...agentDockerEnvironment(cwd) }, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const closed = once(server, 'close');
    const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
    assert.equal(JSON.parse((await lines.next()).value).status, 'walking');
    server.kill('SIGKILL');
    assert.equal(JSON.parse((await lines.next()).value).status, 'paused');
    // The pipe closes when the driver, its last writer, has ended.
    await closed;
    assert.equal(saved().state, 'paused');
    assert.equal(existsSync(path('.env.mark-state.walk.lock')), false);
});

test('the foreground driver starts minutes into a route and tells the panel why it cannot', async (t) => {
    const { path, saved, command, origin } = await markWithRoute(t);
    const driver = await walkDriver(t, path('.'), '--route=trollstien', '--minutes=1');
    await driver.next();
    const { atPercent } = saved();
    assert.ok(atPercent > 0 && atPercent < 50, String(atPercent));
    driver.stop();
    await driver.next();
    await driver.finished();

    // Longer than the walk takes is its last percent, on a new walk.
    const call = await markStdio(t, path('.'));
    await call('mark_walk', { action: 'finish' });
    const long = await walkDriver(t, path('.'), '--route=trollstien', '--minutes=600');
    await long.next();
    assert.equal(saved().atPercent, 99);
    long.stop();
    await long.finished();

    await assert.rejects(command('status', '--minutes=5'), /Usage/);
    const refused = await walkDriver(t, path('.'), '--minutes=5', `--parent=${process.pid}`, `--origin=${origin}`);
    assert.match((await refused.next()).error, /--minutes with --route/);
    assert.equal((await refused.finished()).code, 1);
});

test('a driver started while another Mark command runs waits for it', async (t) => {
    const { path, origin } = await markWithRoute(t);
    const lock = path('.env.mark-state.lock');
    writeFileSync(lock, String(process.pid), { mode: 0o600 });
    const panel = [`--parent=${process.pid}`, `--origin=${origin}`];
    const driver = await walkDriver(t, path('.'), '--route=trollstien', ...panel);
    // As long as a friend command can take on a busy machine.
    await new Promise((release) => setTimeout(release, 6000));
    rmSync(lock);
    assert.equal((await driver.next()).status, 'walking');
    await stopsCleanly(driver, path);
});

test('the foreground driver adopts the explicit live CLI offer, renews, honors Stop and refuses a substituted reservation', async (t) => {
    const { configure, manifest, path, run, command, state, origin } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    state.livePeer = 'walk_peer';
    const call = await markStdio(t, path('.'));
    const driver = await walkDriver(t, path('.'), '--route=configured');
    const started = await driver.next();
    const source = state.fixtureTrips.get(started.tripId).source;
    const offer = await command('request-live', '--peer=' + state.livePeer, '--live-trip-id=' + started.tripId);
    assert.equal(JSON.parse(offer.stdout).liveOffer, 'confirmed');
    state.liveNow = source.until - 30_000;
    const adopted = await driver.next();
    assert.equal(adopted.liveSharing, 'saved');
    assert.equal(source.pulse, 1);
    assert.equal(source.lastUploadEpoch, source.consent_epoch);
    const stopped = await call('mark_walk', { action: 'stop-sharing', tripId: started.tripId });
    assert.equal(stopped.result.liveSharing, 'resolved');
    const next = await driver.next();
    assert.equal(next.liveSharing, 'resolved');
    assert.ok(next.acknowledgedFixes > adopted.acknowledgedFixes);
    assert.equal(source.lastUploadEpoch, undefined);
    assert.equal(source.pair, undefined);
    assert.equal(source.pulse, 1);
    const file = path('.env.mark-state');
    const snapshot = JSON.parse(readFileSync(file, 'utf8'));
    snapshot[origin].walk.uuid = '42c6bdfd-09c8-4fe7-89de-6c45bedc8036';
    writeFileSync(file, JSON.stringify(snapshot));
    const before = state.tripRequests.length;
    driver.stop();
    assert.match((await driver.finished()).error, /saved Mark walk changed/);
    assert.equal(state.tripRequests.length, before);
});

test('the foreground Mark driver waits for its next fix and pauses only its pinned walk', async (t) => {
    const { configure, manifest, path, run, requests, state, origin } = await scenario(t);
    configure();
    manifest();
    installNamedMarkTestRoute(path('.'));
    await run('ensure');
    const call = await markStdio(t, path('.'));
    const step = (action, options = {}) => call('mark_walk', { action, ...options });
    const logins = () => requests.filter((url) => url === '/login').length;

    const before = logins();
    const first = await walkDriver(t, path('.'), '--route=trollstien');
    const started = await first.next();
    assert.equal(started.progressPercent, 50);
    assert.equal(started.simulated, true);
    const lock = path('.env.mark-state.lock');
    writeFileSync(lock, String(process.pid), { mode: 0o600, flag: 'wx' });
    await new Promise((release) => setTimeout(release, Math.max(0, Date.parse(started.nextDueAt) - Date.now()) + 100));
    rmSync(lock);
    const tick = await first.next();
    assert.equal(tick.tripId, started.tripId);
    assert.equal(tick.simulated, true);
    assert.ok(tick.acknowledgedFixes > started.acknowledgedFixes);
    assert.equal(logins() - before, 1);
    first.stop();
    const paused = await first.next();
    assert.equal(paused.status, 'paused');
    assert.equal(paused.simulated, true);
    assert.equal((await first.finished()).code, 0);

    const second = await walkDriver(t, path('.'));
    assert.equal((await second.next()).tripId, started.tripId);
    // Its next position is due in four seconds, about as long as the finish takes on a busy machine, and a step of its
    // holds the state while the walk is replaced. Frozen, it finds the new walk whenever it wakes.
    second.freeze();
    assert.equal((await step('finish')).result.status, 'finished');
    const placed = await step('start', { route: 'configured', atPercent: 25 });
    const replacement = placed.result;
    assert.equal(replacement?.status, 'walking', JSON.stringify(placed));
    assert.notEqual(replacement.tripId, started.tripId);
    const initial = state.fixtureTrips.get(replacement.tripId).points.length;
    second.stop();
    second.thaw();
    assert.match((await second.finished()).error, /saved Mark walk changed/);
    const current = (await step('status')).result;
    assert.equal(current.tripId, replacement.tripId);
    assert.equal(current.status, 'walking');
    assert.equal(state.fixtureTrips.get(replacement.tripId).points.length, initial);
    assert.equal(existsSync(path('.env.mark-state.walk.lock')), false);
    assert.ok(JSON.parse(readFileSync(path('.env.mark-state'), 'utf8'))[origin].walk);
});
