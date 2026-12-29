/** The commands of Mark’s panel, run as the server runs them (tests/mark_panel.test.mjs has their settings). */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import test from 'node:test';
import { promisify } from 'node:util';
import { agentDockerEnvironment } from './browser/agent-workspace.ts';
import {
    answered,
    markStdio,
    markWithRoute,
    panelCommand,
    runPanel,
    scenario,
    tripReply,
    walkDriver,
} from './support/mark-scenario.mjs';

test('the panel’s commands answer known fields, and status asks the app nothing', async (t) => {
    const { path, saved, origin, requests } = await markWithRoute(t);
    const panel = async (...args) => {
        const cwd = path('.');
        const env = { ...process.env, ...agentDockerEnvironment(cwd) };
        const run = promisify(execFile)(process.execPath, ['bin/agent/mark-panel.mjs', ...args, `--origin=${origin}`], {
            cwd,
            env,
        });
        return JSON.parse((await run).stdout);
    };
    assert.deepEqual(await panel('setup'), {});
    const driver = await walkDriver(t, path('.'), '--route=trollstien');
    const { tripId } = await driver.next();
    driver.stop();
    await driver.next();
    await driver.finished();

    const before = requests.length;
    const status = await panel('status');
    assert.equal(requests.length, before);
    assert.equal(status.setup, true);
    assert.deepEqual(status.locks, { driver: 'free', state: 'free' });
    assert.ok(status.routes.includes('trollstien'));
    // What the page reads and the server acts on, and nothing else of the walk.
    assert.deepEqual(Object.keys(status.walk).sort(), ['progressPercent', 'route', 'status', 'tripId']);
    assert.equal(status.walk.tripId, tripId);

    // A driver's step holds the state for a moment: a press waits for it.
    const lock = path('.env.mark-state.lock');
    writeFileSync(lock, String(process.pid), { mode: 0o600, flag: 'wx' });
    const pressed = panel('stop-sharing', `--trip-id=${tripId}`);
    await new Promise((release) => setTimeout(release, 3000));
    rmSync(lock);
    assert.equal((await pressed).walk.tripId, tripId);
    const { walk: finished } = await panel('finish');
    assert.equal(finished.status, 'finished');
    assert.equal(saved().state, 'finished');
    for (const key of Object.keys(finished))
        assert.ok(['status', 'route', 'tripId', 'progressPercent'].includes(key), key);
});

test('the panel’s friend commands run the real tools and answer the outcome alone', async (t) => {
    let pair;
    const row = (state, direction) => ({ id: 9, state, direction, user: { username: 'walk_peer' } });
    const { configure, manifest, path, run, origin } = await scenario(t, {
        async respond(req, res) {
            if (!req.url.startsWith('/account/friends')) return false;
            let body = '';
            for await (const chunk of req) body += chunk;
            if (req.method === 'GET') tripReply(res, 200, { friendships: pair ? [pair] : [] });
            else if (req.url === '/account/friends/conditional') {
                assert.deepEqual(JSON.parse(body), { username: 'walk_peer' });
                pair = row('pending', 'outgoing');
                tripReply(res, 201, { friendship: pair });
            } else if (req.url === '/account/friends/9/conditional/accept') {
                pair = row('accepted', 'incoming');
                tripReply(res, 200, { friendship: pair });
            } else {
                assert.deepEqual([req.method, req.url], ['DELETE', '/account/friends/9/conditional']);
                pair = undefined;
                tripReply(res, 204);
            }
            return true;
        },
    });
    configure();
    manifest();
    await run('ensure');
    const panel = (command) => panelCommand(path('.'), origin, command, '--peer=walk_peer');

    assert.deepEqual(await panel('request'), answered('requested'));
    assert.deepEqual(await panel('request'), answered('unchanged'));
    assert.deepEqual(await panel('cancel'), answered('cancelled'));
    pair = row('pending', 'incoming');
    assert.deepEqual(await panel('accept'), answered('accepted'));
    pair = row('pending', 'incoming');
    assert.deepEqual(await panel('decline'), answered('declined'));
    // Nothing waits: the refusal, the tool's next step and nothing else.
    const refused = await panel('decline');
    assert.equal(refused.code, 1);
    assert.deepEqual(Object.keys(refused.reply).sort(), ['error', 'next']);
});

test('the panel verifies Mark’s account and never offers his walk again before it has said the offer ended', async (t) => {
    const { configure, manifest, path, run, state, origin } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    state.livePeer = 'walk_peer';
    const call = await markStdio(t, path('.'));
    const step = async (action) => (await call('mark_walk', { action })).result;
    const { tripId } = (await call('mark_walk', { action: 'start', route: 'configured' })).result;
    const saved = () => JSON.parse(readFileSync(path('.env.mark-state'), 'utf8'))[origin];
    const panel = (...args) => panelCommand(path('.'), origin, ...args);
    const offer = (peer = 'walk_peer') => panel('request-live', `--peer=${peer}`, `--trip-id=${tripId}`);
    const source = () => state.fixtureTrips.get(tripId).source;
    const made = () => new Set((state.liveRequests ?? []).map(({ operation }) => operation)).size;
    /** The friend's end of the offer goes away, and the walk's next step finds that out. */
    const declined = async () => {
        delete source().pair;
        delete state.livePair;
        const { nextDueAt } = await step('status');
        await new Promise((done) => setTimeout(done, Math.max(0, Date.parse(nextDueAt) - Date.now())));
        assert.equal((await step('advance')).liveSharing, 'resolved');
    };
    const ended = async () => {
        const before = state.liveRequests.length;
        const reply = await offer();
        assert.equal(reply.code, 1, JSON.stringify(reply.reply));
        assert.match(reply.reply.error, /has ended/);
        assert.match(reply.reply.next, /Send again/);
        assert.equal(state.liveRequests.length, before, 'an ended offer was sent again');
    };

    assert.deepEqual(await panel('account'), { code: 0, reply: { accountId: saved().accountId } });

    // A refused offer is told as the tool tells it, with no step to take: the offer it sent no longer stands. The
    // press after it retries that decision, and is told it ended.
    const refused = await offer('missing_peer');
    assert.equal(refused.code, 1);
    assert.deepEqual(Object.keys(refused.reply), ['error']);
    await ended();
    // Told that, the next press makes a new offer, and one that stands is verified, not made or announced again.
    assert.deepEqual(await offer(), answered('requested'));
    assert.equal(source().pair.id, 42);
    assert.deepEqual(await offer(), answered('unchanged'));
    assert.equal(made(), 2);

    // Stopping the sharing from the panel says it ended.
    await panel('stop-sharing', `--trip-id=${tripId}`);
    delete state.livePair;
    // The reply of this offer is lost. The retry verifies the same one, and is the first to announce it.
    state.failAfter = 'POST live/requests';
    assert.equal((await offer()).code, 1);
    assert.deepEqual(await offer(), answered('requested'));
    assert.deepEqual(await offer(), answered('unchanged'));
    assert.equal(made(), 3);

    // A lost reply, a decline and a step of the walk: pressing again must not offer the walk to the same account anew.
    await panel('stop-sharing', `--trip-id=${tripId}`);
    delete state.livePair;
    state.failAfter = 'POST live/requests';
    assert.equal((await offer()).code, 1);
    assert.equal(made(), 4);
    await declined();
    await ended();
    assert.equal(made(), 4);
    assert.deepEqual(await offer(), answered('requested'));
    assert.equal(made(), 5);
});

/**
 * A module for a command to load first. It runs `body` each time the command goes to take Mark's state, with the
 * count in `taken`: a deterministic way to act between what a command reads without the lock and what it does.
 */
function atStateLock(path, body) {
    const file = path(`at-lock-${randomUUID()}.mjs`);
    writeFileSync(
        file,
        `import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.openSync;
let taken = 0;
fs.openSync = (file, ...rest) => {
    if (file === '.env.mark-state.lock') {
        taken += 1;
        ${body}
    }
    return open(file, ...rest);
};
syncBuiltinESMExports();
`,
    );
    return file;
}

test('the panel announces an offer once: when its press sends it, however the decision was left', async (t) => {
    const { configure, manifest, path, run, state, origin } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    state.livePeer = 'walk_peer';
    const call = await markStdio(t, path('.'));
    const { tripId } = (await call('mark_walk', { action: 'start', route: 'configured' })).result;
    const saved = () => JSON.parse(readFileSync(path('.env.mark-state'), 'utf8'))[origin].walk.live;
    const args = ['request-live', '--peer=walk_peer', `--trip-id=${tripId}`];
    const offer = (load) => runPanel(path('.'), origin, args, load);
    const stop = async () => {
        await panelCommand(path('.'), origin, 'stop-sharing', `--trip-id=${tripId}`);
        delete state.livePair;
    };

    // A terminal is cut off before its request leaves: the panel's press is the one that sends it.
    state.failBefore = 'POST live/requests';
    const cut = await call('dev_friend', { action: 'request-live', peer: state.livePeer, liveTripId: tripId });
    assert.equal(cut.isError, true);
    assert.equal(state.liveRequests, undefined);
    assert.deepEqual(await offer(), answered('requested'));
    assert.deepEqual(await offer(), answered('unchanged'));

    // The panel's own reply is lost: the press that verifies the offer is the first to announce it.
    await stop();
    state.failAfter = 'POST live/requests';
    const lost = await offer();
    assert.equal(lost.code, 1);
    assert.match(lost.reply.next, /Send again to check the same offer/);
    assert.deepEqual(await offer(), answered('requested'));
    assert.deepEqual(await offer(), answered('unchanged'));

    // A terminal makes a new offer while the panel's press waits for Mark's state: it is not the panel's.
    await stop();
    const terminal = [
        'bin/agent/dev-friend.mjs',
        'reoffer-live',
        `--peer=${state.livePeer}`,
        `--live-trip-id=${tripId}`,
        `--after=${saved().resolved}`,
    ];
    const meanwhile = atStateLock(
        path,
        `if (taken === 1) execFileSync(process.execPath, ${JSON.stringify(terminal)}, { stdio: 'ignore' });`,
    );
    const before = saved().confirmation;
    assert.deepEqual(await offer(meanwhile), answered('unchanged'));
    assert.notEqual(saved().confirmation, before);
});

test('the panel ends a walk once: a press on a finished walk says that it ended nothing', async (t) => {
    const { path, origin } = await markWithRoute(t);
    const driver = await walkDriver(t, path('.'), '--route=trollstien');
    await driver.next();
    driver.stop();
    await driver.next();
    await driver.finished();

    const ends = async () => {
        const { reply } = await panelCommand(path('.'), origin, 'finish');
        return [reply.walk?.status, reply.ended];
    };
    assert.deepEqual(await ends(), ['finished', true]);
    assert.deepEqual(await ends(), ['finished', false]);
});

test('the panel sets Mark up only while nobody moves him, a terminal included', async (t) => {
    const { path, origin } = await markWithRoute(t);
    const setup = async () => (await panelCommand(path('.'), origin, 'setup')).reply;
    const lock = path('.env.mark-state.walk.lock');

    const driver = await walkDriver(t, path('.'), '--route=trollstien');
    await driver.next();
    assert.deepEqual(await setup(), { moving: true });
    driver.stop();
    await driver.next();
    await driver.finished();

    // A terminal on the host beside a container: nothing here can tell that its driver is gone.
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(lock, `${gone}\nanother-host\n`);
    assert.deepEqual(await setup(), { moving: true });
    // One proven gone moves nobody.
    writeFileSync(lock, `${gone}\n${hostname()}\n`);
    assert.deepEqual(await setup(), {});
});

/**
 * A walk started for the panel, and what its log is owed. Each case has its own, and a failed one prints what every
 * press answered: on a machine that stalls, an earlier press can be the one that failed.
 */
async function owedLog(t) {
    let losing = false;
    let silent = false;
    const { configure, manifest, path, run, state, origin } = await scenario(t, {
        respond(req) {
            const live = req.url.endsWith('/live') || req.url.endsWith('/live/requests');
            // The app stops answering right after the offer's reply was lost.
            if (silent && live && req.method === 'GET') {
                silent = false;
                req.socket.destroy();
                return true;
            }
            if (losing && live && req.method === 'POST') {
                losing = false;
                silent = true;
            }
            return false;
        },
    });
    configure();
    manifest();
    await run('ensure');
    state.livePeer = 'walk_peer';
    const call = await markStdio(t, path('.'));
    const started = await call('mark_walk', { action: 'start', route: 'configured' });
    assert.equal(started.result?.status, 'walking', JSON.stringify(started));
    const { tripId } = started.result;
    const answers = [];
    t.after(() => t.passed || t.diagnostic(answers.join('\n')));
    const panel = async (...args) => {
        const { reply } = await panelCommand(path('.'), origin, ...args);
        answers.push(`${args.join(' ')}: ${JSON.stringify(reply)}`);
        return reply;
    };
    const offer = (by = 7, peer = 'walk_peer') =>
        panel('request-live', `--peer=${peer}`, `--trip-id=${tripId}`, `--by=${by}`);
    const stop = async (by = 6) => {
        const { stopped } = await panel('stop-sharing', `--trip-id=${tripId}`, `--by=${by}`);
        delete state.livePair;
        return stopped;
    };
    /** What the log has still to hear of, as the panel asks: it is told each only once. */
    const claimed = async () => {
        const { unlogged } = await panel('status');
        const { owed } = await panel('claim');
        assert.equal(unlogged, owed.length > 0);
        assert.deepEqual(await panel('claim'), { owed: [] });
        return owed.map(({ action, by }) => `${action} ${by}`);
    };
    const made = () => new Set((state.liveRequests ?? []).map(({ operation }) => operation)).size;

    /** The panel's process is killed as soon as it has saved that the log is owed `action`. */
    const killedOnce = async (action, ...args) => {
        const hook = path(`killed-${action}.mjs`);
        writeFileSync(
            hook,
            `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
    rename(from, to);
    if (to === '.env.mark-state' && fs.readFileSync(to, 'utf8').includes('"action": "${action}"'))
        process.kill(process.pid, 'SIGKILL');
};
syncBuiltinESMExports();
`,
        );
        // Killed, it answers nothing at all.
        const answer = await runPanel(path('.'), origin, [action, ...args], hook).catch(() => 'killed');
        assert.equal(answer, 'killed', JSON.stringify(answer));
        assert.deepEqual(await panel('unlock'), { cleared: 1 });
    };
    /** The app stops answering the next look at the offer; or that only once the next offer's reply was lost. */
    const silence = () => (silent = true);
    const lose = () => {
        state.failAfter = 'POST live/requests';
        losing = true;
    };
    return { tripId, state, panel, offer, stop, claimed, made, killedOnce, silence, lose };
}

test('the panel’s log is owed a live offer and a stop that happened, once, and nothing that did not', async (t) => {
    const { state, offer, stop, claimed } = await owedLog(t);

    // Sent and confirmed; a press that only verifies it adds nothing.
    assert.deepEqual(await offer(), { outcome: 'requested' });
    assert.deepEqual(await claimed(), ['request-live 7']);
    assert.deepEqual(await offer(8), { outcome: 'unchanged' });
    assert.equal(await stop(), true);
    assert.deepEqual(await claimed(), ['stop-sharing 6']);
    // Nothing is shared now, so nothing is stopped.
    assert.equal(await stop(), false);
    assert.deepEqual(await claimed(), []);

    // Refused, and then: cut off before it left. Neither offer was made.
    assert.ok((await offer(7, 'missing_peer')).error);
    assert.deepEqual(await claimed(), []);
    assert.match((await offer(7, 'missing_peer')).next, /Send again/);
    state.failBefore = 'POST live/requests';
    assert.ok((await offer()).error);
    assert.equal(await stop(), false);
    assert.deepEqual(await claimed(), []);
});

test('the panel’s log is owed a live offer whose reply was lost, under whoever made it', async (t) => {
    const { state, offer, stop, claimed, lose } = await owedLog(t);

    // The reply is lost: the offer is found to stand at once, and a retry adds nothing.
    state.failAfter = 'POST live/requests';
    assert.ok((await offer()).error);
    assert.deepEqual(await claimed(), ['request-live 7']);
    assert.deepEqual(await offer(), { outcome: 'requested' });
    assert.deepEqual(await claimed(), []);
    await stop();
    assert.deepEqual(await claimed(), ['stop-sharing 6']);

    // The reply is lost and the app then silent: nothing is known yet, and Stop sharing finds it out.
    lose();
    assert.ok((await offer()).error);
    assert.deepEqual(await claimed(), []);
    assert.equal(await stop(), true);
    assert.deepEqual(await claimed(), ['request-live 7', 'stop-sharing 6']);

    // The same, and another administrator presses: the offer stays the first one's, who made it.
    lose();
    assert.ok((await offer(7)).error);
    assert.deepEqual(await offer(8), { outcome: 'requested' });
    assert.deepEqual(await claimed(), ['request-live 7']);
    await stop();
    assert.deepEqual(await claimed(), ['stop-sharing 6']);
});

test('the panel’s log is owed a stop whose reply was lost, under the press that stopped it', async (t) => {
    const { state, panel, offer, stop, claimed, silence } = await owedLog(t);

    // A stop whose own reply is lost stays with who pressed it, when another presses again.
    assert.deepEqual(await offer(), { outcome: 'requested' });
    assert.deepEqual(await claimed(), ['request-live 7']);
    state.failAfter = 'DELETE live';
    assert.equal(await stop(3), undefined);
    assert.equal(await stop(4), true);
    assert.deepEqual(await claimed(), ['stop-sharing 3']);

    // A stop cut off before it saw the audience had nothing to stop, and the next press finds nothing either.
    silence();
    assert.equal(await stop(3), undefined);
    assert.equal(await stop(4), false);
    assert.deepEqual(await claimed(), []);
    // With someone to see the walk, the press that sees them is the one that stops it.
    assert.deepEqual(await offer(), { outcome: 'requested' });
    assert.deepEqual(await claimed(), ['request-live 7']);
    silence();
    assert.equal(await stop(3), undefined);
    assert.equal(await stop(4), true);
    assert.deepEqual(await claimed(), ['stop-sharing 4']);

    // A withdrawal nobody pressed Stop for, here the one that ending the walk begins with, is the press's that
    // completes it.
    assert.deepEqual(await offer(), { outcome: 'requested' });
    assert.deepEqual(await claimed(), ['request-live 7']);
    state.failAfter = 'DELETE live';
    assert.ok((await panel('finish', '--by=3')).error);
    assert.deepEqual(await claimed(), []);
    assert.equal(await stop(4), true);
    assert.deepEqual(await claimed(), ['stop-sharing 4']);
});

test('the panel’s log is owed what happened just before the tool was killed', async (t) => {
    const { tripId, state, panel, offer, stop, claimed, made, killedOnce, lose } = await owedLog(t);

    await killedOnce('request-live', '--peer=walk_peer', `--trip-id=${tripId}`, '--by=9');
    assert.deepEqual(await claimed(), ['request-live 9']);
    await killedOnce('stop-sharing', `--trip-id=${tripId}`, '--by=12');
    assert.deepEqual(await claimed(), ['stop-sharing 12']);
    delete state.livePair;
    assert.equal(await stop(), false);
    assert.deepEqual(await claimed(), []);

    // The walk ends before anyone asks about the offer: it is remembered past the walk, and so is the end.
    lose();
    assert.ok((await offer()).error);
    const before = made();
    await killedOnce('finish', '--by=11');
    assert.equal(made(), before);
    assert.deepEqual(await claimed(), ['request-live 7', 'finish 11']);
    // Pressed again it ends nothing, and the log is owed nothing.
    assert.equal((await panel('finish', '--by=12')).ended, false);
    assert.deepEqual(await claimed(), []);
});

test('the panel’s log is owed an end whose reply was lost, under who pressed first', async (t) => {
    const { state, panel, claimed } = await owedLog(t);

    // An end whose reply was lost is the first presser's, whoever completes it.
    state.failAfter = 'PATCH unshared';
    assert.ok((await panel('finish', '--by=3')).error);
    assert.equal(state.failAfter, undefined, 'the end reached the app, and only its reply was lost');
    assert.deepEqual(await claimed(), []);
    assert.equal((await panel('finish', '--by=4')).walk.status, 'finished');
    assert.deepEqual(await claimed(), ['finish 3']);
});
