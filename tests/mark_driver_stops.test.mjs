/** A stopped driver pauses its walk within the time the server gives it, whatever stalls. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { requestLimit } from '../bin/agent/session.mjs';
import { markWithRoute, stopsCleanly, walkDriver } from './support/mark-scenario.mjs';

test('a stopped driver pauses its walk in its own state when the app is already gone', async (t) => {
    let gone = false;
    // A restarting server stops listening before it stops the driver it started.
    const { path, saved, origin } = await markWithRoute(t, {
        respond: (req) => gone && (req.socket.destroy(), true),
    });
    const driver = await walkDriver(
        t,
        path('.'),
        '--route=trollstien',
        `--parent=${process.pid}`,
        `--origin=${origin}`,
    );
    const started = await driver.next();
    gone = true;
    driver.terminate();
    const paused = await driver.next();
    assert.deepEqual([paused.status, paused.tripId], ['paused', started.tripId]);
    assert.equal((await driver.finished()).code, 0);
    assert.equal(saved().state, 'paused');
    assert.equal(existsSync(path('.env.mark-state.walk.lock')), false);

    gone = false;
    const resumed = await walkDriver(t, path('.'));
    assert.deepEqual((({ status, tripId }) => [status, tripId])(await resumed.next()), ['walking', started.tripId]);
    resumed.stop();
    assert.equal((await resumed.next()).status, 'paused');
});

test('a stopped driver has its walk paused within the time the server gives it, however slow the app', async (t) => {
    let slow;
    const { path, saved, origin, command, state } = await markWithRoute(t, {
        // Every answer takes almost as long as a request may.
        async respond() {
            if (slow) {
                slow();
                await new Promise((release) => setTimeout(release, requestLimit - 500));
            }
            return false;
        },
    });
    const driver = await walkDriver(
        t,
        path('.'),
        '--route=trollstien',
        `--parent=${process.pid}`,
        `--origin=${origin}`,
    );
    const started = await driver.next();
    // With the walk shared live, a step and the pause after it are several requests each.
    state.livePeer = 'walk_peer';
    await command('request-live', '--peer=walk_peer', `--live-trip-id=${started.tripId}`);

    // Stopped as its next step asks the app for the first time.
    await new Promise((arrived) => {
        slow = () => arrived();
    });
    const stopping = Date.now();
    driver.terminate();
    assert.equal((await driver.finished()).code, 0);
    const grace = Number(/const STOP_GRACE: i64 = (\d+);/.exec(readFileSync('src/support/mark.rs', 'utf8'))[1]);
    assert.ok(Date.now() - stopping < grace * 1000, `${Date.now() - stopping} ms`);
    assert.equal(saved().state, 'paused');
    assert.equal(existsSync(path('.env.mark-state.walk.lock')), false);
    assert.equal(existsSync(path('.env.mark-state.lock')), false);
});

test('a stopped driver has its walk paused within that time even when Docker stops answering', async (t) => {
    let slow = false;
    const { path, saved, origin } = await markWithRoute(t, {
        // The app is busy too: what still reaches it after the stop is not answered in time.
        async respond() {
            if (slow) await new Promise((release) => setTimeout(release, requestLimit - 500));
            return false;
        },
    });
    const driver = await walkDriver(
        t,
        path('.'),
        '--route=trollstien',
        `--parent=${process.pid}`,
        `--origin=${origin}`,
    );
    await driver.next();
    slow = true;
    // Docker is slow to name its context and its daemon no longer answers: every check of the listener asks both,
    // and nothing is heard while it waits.
    writeFileSync(
        path('bin/docker'),
        '#!/bin/sh\nif [ "$1" = context ]; then echo >> asked; sleep 4; echo unix:///test.sock; else exec sleep 60; fi\n',
    );
    while (!existsSync(path('asked'))) await new Promise((release) => setTimeout(release, 20));
    const stopping = Date.now();
    driver.terminate();
    assert.equal((await driver.finished()).code, 0);
    const grace = Number(/const STOP_GRACE: i64 = (\d+);/.exec(readFileSync('src/support/mark.rs', 'utf8'))[1]);
    assert.ok(Date.now() - stopping < grace * 1000, `${Date.now() - stopping} ms`);
    assert.equal(saved().state, 'paused');
    assert.equal(existsSync(path('.env.mark-state.walk.lock')), false);
    assert.equal(existsSync(path('.env.mark-state.lock')), false);
});

test('a driver stopped twice still pauses its walk and leaves no lock', async (t) => {
    let slow;
    const { path, saved, origin } = await markWithRoute(t, {
        async respond() {
            if (slow) {
                slow();
                await new Promise((release) => setTimeout(release, 2000));
            }
            return false;
        },
    });
    const panel = [`--parent=${process.pid}`, `--origin=${origin}`];
    const driver = await walkDriver(t, path('.'), '--route=trollstien', ...panel);
    await driver.next();
    await new Promise((arrived) => (slow = arrived));
    // `laravel dev` restarts the app when a file is saved: its nodemon stops every process under it, this one too,
    // and so does the server it stopped.
    driver.terminate();
    await new Promise((release) => setTimeout(release, 300));
    await stopsCleanly(driver, path);
    assert.equal(saved().state, 'paused');
});

test('a stopped driver has its walk paused within that time when Docker and lsof all stall in one check', async (t) => {
    const { path, saved, origin } = await markWithRoute(t);
    const panel = [`--parent=${process.pid}`, `--origin=${origin}`];
    const driver = await walkDriver(t, path('.'), '--route=trollstien', ...panel);
    await driver.next();
    // Each answers just within its limit, so one check of the listener takes longer than a stopped driver has.
    const stalled = 'echo >> asked\nsleep 4.5\n';
    writeFileSync(path('bin/lsof'), `#!/bin/sh\n${stalled}PATH=/usr/sbin:/usr/bin:/bin exec lsof "$@"\n`, {
        mode: 0o700,
    });
    writeFileSync(path('bin/docker'), `#!/bin/sh\n${stalled}[ "$1" = context ] && echo unix:///test.sock\n`);
    while (!existsSync(path('asked'))) await new Promise((release) => setTimeout(release, 20));
    await stopsCleanly(driver, path);
    assert.equal(saved().state, 'paused');
});

test('a driver stopped while it is still signing in ends by itself and leaves no lock', async (t) => {
    let arrived;
    const { path, saved, origin } = await markWithRoute(t, {
        // Every answer takes almost as long as a request may.
        async respond() {
            if (arrived) {
                arrived();
                await new Promise((release) => setTimeout(release, requestLimit - 500));
            }
            return false;
        },
    });
    const signingIn = new Promise((resolve) => (arrived = resolve));
    const panel = [`--parent=${process.pid}`, `--origin=${origin}`];
    const driver = await walkDriver(t, path('.'), '--route=trollstien', ...panel);
    await signingIn;
    await stopsCleanly(driver, path);
    assert.equal(saved(), undefined);
});

test('a driver stopped while signing in ends in time even when Docker stops answering', async (t) => {
    const { path, origin } = await markWithRoute(t);
    // Docker is slow to name its context and its daemon no longer answers: every check of the listener asks both.
    writeFileSync(
        path('bin/docker'),
        '#!/bin/sh\nif [ "$1" = context ]; then echo >> asked; sleep 4; echo unix:///test.sock; else exec sleep 60; fi\n',
    );
    const asked = () => (existsSync(path('asked')) ? readFileSync(path('asked'), 'utf8').length : 0);
    const panel = [`--parent=${process.pid}`, `--origin=${origin}`];
    const driver = await walkDriver(t, path('.'), '--route=trollstien', ...panel);
    // The last check of the app before signing in, which the sign-in's own check follows.
    while (asked() < 3) await new Promise((release) => setTimeout(release, 20));
    await stopsCleanly(driver, path);
});
