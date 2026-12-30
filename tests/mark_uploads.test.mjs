/** Mark’s simulated walks: upload, repair, reset and his own route, through the real CLI and MCP. */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { markFixes, waypointLoop } from '../bin/agent/mark-route.mjs';
import { agentDockerEnvironment, agentWorkspace } from './browser/agent-workspace.ts';
import { markTestWaypoints } from './browser/mark-fixture.ts';
import { markStdio, scenario, tripReply } from './support/mark-scenario.mjs';

test('an explicit create collision never authorizes an upload or a later reset', async (t) => {
    const { configure, manifest, path, origin, run, state } = await scenario(t);
    configure();
    manifest();
    state.putCollision = true;
    assert.equal((await run('ensure')).history.loop, 'edited');
    const fixture = JSON.parse(readFileSync(path('.env.mark-state')))[origin].fixtures.loop;
    assert.equal(fixture.phase, 'edited');
    await run('ensure');
    for (const mode of ['interrupted', 'malformed']) {
        const id = JSON.parse(readFileSync(path('.env.mark-state')))[origin].fixtures.private.uuid;
        state.fixtureTrips.delete(id);
        state.deleted.add(id);
        state.putCollision = mode;
        assert.equal((await run('repair')).history.private, 'edited');
        assert.equal((await run('ensure')).history.private, 'edited');
    }
    assert.equal((await run('reset')).history.loop, 'edited-or-incomplete');
    assert.equal(state.fixtureTrips.get(fixture.uuid).points.length, 0);
});

test('an interrupted create, batch and finish resumes with the same trip and strictly acknowledged points', async (t) => {
    const { configure, manifest, path, origin, command, run, state } = await scenario(t);
    configure();
    manifest();
    const saved = () => JSON.parse(readFileSync(path('.env.mark-state')))[origin];
    state.failBefore = 'PUT';
    await assert.rejects(command('ensure'), /did not finish the request/);
    const ids = Object.values(saved().fixtures).map((fixture) => fixture.uuid);
    assert.equal(state.fixtureTrips.size, 0);
    state.failAfter = 'PUT';
    await assert.rejects(command('ensure'), /did not finish the request/);
    assert.equal(state.fixtureTrips.size, 1);
    state.failBefore = 'POST unshared/points';
    await assert.rejects(command('ensure'), /did not finish the request/);
    assert.equal(saved().fixtures.loop.nextSeq, 0);
    const retried = await run('ensure');
    assert.equal(retried.history.loop, 'uploaded');
    // The remaining fault boundaries run against a second set of reservations.
    for (const id of ids) {
        state.fixtureTrips.delete(id);
        state.deleted.add(id);
    }
    state.failAfter = 'POST unshared/points';
    await assert.rejects(command('repair'), /did not finish the request/);
    const restoredId = saved().fixtures.loop.uuid;
    assert.ok(!ids.includes(restoredId));
    assert.ok(state.fixtureTrips.get(restoredId).trip.next_seq > 0);
    assert.equal(saved().fixtures.loop.nextSeq, 0);
    state.failBefore = 'PATCH unshared';
    await assert.rejects(command('repair'), /did not finish the request/);
    state.failAfter = 'PATCH unshared';
    await assert.rejects(command('repair'), /did not finish the request/);
    assert.equal(saved().fixtures.loop.phase, 'finishing');
    assert.equal(state.fixtureTrips.get(restoredId).trip.name, 'Skog og mark');
    const done = await run('repair');
    assert.equal(done.history.loop, 'finished');
    assert.equal(state.fixtureTrips.size, 3);
    assert.equal(saved().fixtures.loop.uuid, restoredId);
    const firstPointCount = state.pointsReceived;
    const repeat = await run('ensure');
    assert.equal(repeat.pointsSent, 0);
    assert.equal(repeat.tripRequests, 3);
    assert.equal(state.pointsReceived, firstPointCount);
    for (const { trip, points } of state.fixtureTrips.values()) {
        assert.equal(points.length, trip.next_seq);
        assert.deepEqual(
            points.map(({ seq }) => seq),
            points.map((_, i) => i),
        );
    }
});

test('setup preserves edits and deleted stretches, repair opts into missing UUIDs and reset protects shares', async (t) => {
    const { configure, manifest, path, origin, command, run, state } = await scenario(t);
    configure();
    manifest();
    const initial = await run('ensure');
    const saved = () => JSON.parse(readFileSync(path('.env.mark-state')))[origin];
    const original = saved();
    const [loop, out, privateWalk] = Object.values(original.fixtures);
    const edited = state.fixtureTrips.get(loop.uuid);
    edited.trip.name = 'Edited walk';
    edited.trip.totals.point_count--;
    edited.points.splice(4, 1);
    const shared = state.fixtureTrips.get(out.uuid);
    shared.shared = true;
    const repeat = await run('ensure');
    assert.equal(repeat.pointsSent, 0);
    assert.equal(edited.trip.name, 'Edited walk');
    assert.equal(edited.points.length, edited.trip.next_seq - 1);
    assert.equal(initial.pointsSent, state.pointsReceived);
    state.fixtureTrips.delete(privateWalk.uuid);
    state.deleted.add(privateWalk.uuid);
    const missing = await run('ensure');
    assert.equal(missing.history.private, 'missing');
    assert.match(missing.next, /make mark-repair/);
    assert.equal(saved().fixtures.private.uuid, privateWalk.uuid);
    await run('repair');
    assert.notEqual(saved().fixtures.private.uuid, privateWalk.uuid);
    assert.equal(state.fixtureTrips.size, 3);
    const oldFixtures = saved().fixtures;
    const dry = await run('reset');
    assert.deepEqual(dry.history, { loop: 'edited-or-incomplete', 'out-and-back': 'shared', private: 'replace' });
    assert.deepEqual(saved().fixtures, oldFixtures);
    assert.deepEqual(Object.keys(saved().reset.candidates), ['private']);
    state.editBeforeDelete = true;
    shared.shared = false;
    const refused = JSON.parse((await command('reset', '--apply')).stdout);
    assert.deepEqual(refused.history, { private: 'changed-since-preview' });
    assert.equal(state.fixtureTrips.size, 3);
    assert.equal(state.deleted.size, 1);
    state.guardUnsupported = true;
    state.editBeforeDelete = false;
    const deleteCount = state.tripRequests.filter(({ method }) => method === 'DELETE').length;
    const unsupported = await run('reset');
    assert.ok(Object.values(unsupported.history).every((status) => status === 'guard-unavailable'));
    assert.equal(state.tripRequests.filter(({ method }) => method === 'DELETE').length, deleteCount);
    assert.equal(state.fixtureTrips.size, 3);
});

test('an older server cannot consume an approved reset or acknowledge its new route', async (t) => {
    const { configure, manifest, path, origin, command, run, state } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const record = path('.env.mark-state');
    const saved = () => JSON.parse(readFileSync(record))[origin];
    const original = saved();
    const skipped = state.fixtureTrips.get(original.fixtures.private.uuid);
    skipped.shared = true;
    writeFileSync(path('.env.mark-route'), JSON.stringify([{ lat: 61.501, lon: 8.783 }]));
    await run('reset');
    const approved = saved().reset;
    assert.deepEqual(Object.keys(approved.candidates), ['loop', 'out-and-back']);
    assert.notEqual(approved.routeHash, original.routeHash);
    const before = readFileSync(record);
    skipped.shared = false;
    state.guardUnsupported = true;
    await assert.rejects(command('reset', '--apply'), /Rebuild the local app/);
    assert.deepEqual(readFileSync(record), before);
    await assert.rejects(command('reset'), /Rebuild the local app/);
    assert.deepEqual(readFileSync(record), before);
    assert.ok(!state.tripRequests.some(({ method }) => method === 'DELETE'));
    state.guardUnsupported = false;
    const applied = JSON.parse((await command('reset', '--apply')).stdout);
    assert.deepEqual(applied.history, { loop: 'replaced', 'out-and-back': 'replaced' });
    assert.deepEqual(
        [...state.deleted],
        Object.values(approved.candidates).map(({ uuid }) => uuid),
    );
    assert.equal(saved().routeHash, approved.routeHash);
    assert.equal(saved().reset, undefined);
    assert.deepEqual(saved().fixtures.private, original.fixtures.private);
});

test('changed route needs an explicit reset and a lost guarded delete resumes its one pending replacement', async (t) => {
    const { configure, manifest, path, origin, command, run, state } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    await assert.rejects(command('reset', '--apply'), /preview this route/);
    const saved = () => JSON.parse(readFileSync(path('.env.mark-state')))[origin];
    const original = saved();
    const route = path('.env.mark-route');
    writeFileSync(route, JSON.stringify([{ lat: 61.501, lon: 8.783 }]));
    await assert.rejects(command('ensure'), /route changed.*mark-reset/);
    const dry = await run('reset');
    assert.ok(Object.values(dry.history).every((value) => value === 'replace'));
    assert.deepEqual(saved().fixtures, original.fixtures);
    assert.equal(Object.keys(saved().reset.candidates).length, 3);
    state.failBefore = 'DELETE unshared';
    await assert.rejects(command('reset', '--apply'), /did not finish the request/);
    const pending = saved().fixtures.loop.replacing;
    assert.ok(pending.uuid);
    assert.equal(state.fixtureTrips.size, 3);
    await assert.rejects(command('ensure'), /reset is pending/);
    state.failAfter = 'DELETE unshared';
    await assert.rejects(command('reset', '--apply'), /did not finish the request/);
    assert.equal(state.fixtureTrips.size, 2);
    assert.deepEqual(saved().fixtures.loop.replacing, pending);
    await command('reset', '--apply');
    assert.equal(state.fixtureTrips.size, 0);
    assert.equal(saved().fixtures.loop.uuid, pending.uuid);
    await run('ensure');
    assert.equal(state.fixtureTrips.size, 3);
    assert.ok(Object.values(saved().fixtures).every((fixture) => fixture.phase === 'finished'));
});

test('make reset requires the separate apply target even with inherited flags or assignments', async () => {
    const make = (target, args = [], env = {}) =>
        promisify(execFile)('make', ['-n', target, ...args], { env: { ...process.env, ...env } });
    assert.match((await make('mark-reset-apply')).stdout, /reset --apply/);
    for (const value of ['1', '1 ', '11', '1 typo', '$(value payload)'])
        assert.doesNotMatch((await make('mark-reset', [`apply=${value}`])).stdout, /--apply/);
    for (const inherited of [
        { apply: '1' },
        { MAKEFLAGS: 'apply=1' },
        { MAKEFLAGS: ' -- apply=1' },
        { MFLAGS: ' -- apply=1' },
    ])
        assert.doesNotMatch((await make('mark-reset', [], inherited)).stdout, /--apply/);
});

test('make mark-walk forwards explicit arguments without exporting them', async (t) => {
    const cwd = agentWorkspace();
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    copyFileSync('Makefile', resolve(cwd, 'Makefile'));
    writeFileSync(resolve(cwd, 'bin/node'), '#!/bin/sh\nenv | cut -d= -f1 | sort\nprintf "<%s>\\n" "$@"\n', {
        mode: 0o700,
    });
    const { stdout } = await promisify(execFile)(
        'make',
        ['mark-walk', 'action=start', 'route=trollstien', 'at_percent=50', 'to_percent=60', 'trip_id=example'],
        { cwd, env: { ...process.env, ...agentDockerEnvironment(cwd) } },
    );
    for (const name of ['action', 'route', 'at_percent', 'to_percent', 'trip_id'])
        assert.ok(!stdout.split('\n').includes(name));
    assert.match(stdout, /<start>\n<--route=trollstien>\n<--at-percent=50>\n<--to-percent=60>\n<--trip-id=example>/);
});

test('status reads simulated walks without loading the route core', async (t) => {
    const { configure, manifest, path, run } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    rmSync(path('resources/wasm/turlink_core.wasm'));
    const result = await run('status');
    assert.equal(result.status, 'ready');
    assert.equal(result.simulated, true);
    assert.equal(result.history.loop, 'finished');
});

test('legacy snapshots preserve the exact pending batch until the server is upgraded', async (t) => {
    const { configure, manifest, path, origin, command, run, state } = await scenario(t);
    configure();
    manifest();
    state.failAfter = 'POST unshared/points';
    state.failOnlyFullBatch = true;
    await assert.rejects(command('ensure'), /did not finish the request/);
    const before = readFileSync(path('.env.mark-state'));
    const fixture = JSON.parse(before)[origin].fixtures['out-and-back'];
    assert.equal(fixture.pendingThrough, 500);
    for (const fields of [
        ['revision', 'generation', 'pristine_upload', 'has_sensors'],
        ['has_sensors'],
        ['generation'],
        ['pristine_upload'],
        ['revision'],
    ]) {
        state.omitGuardFields = fields;
        await assert.rejects(command('ensure'), /Rebuild the local app/);
        assert.deepEqual(readFileSync(path('.env.mark-state')), before);
    }
    delete state.omitGuardFields;
    assert.equal((await run('ensure')).history['out-and-back'], 'uploaded');
    assert.ok(state.fixtureTrips.get(fixture.uuid).trip.ended_at_ms);
});

test('missing guard revisions on successful writes and summaries require a rebuild', async (t) => {
    const { configure, manifest, path, origin, command, run, state } = await scenario(t);
    configure();
    manifest();
    const saved = () => JSON.parse(readFileSync(path('.env.mark-state')))[origin].fixtures.loop;
    for (const [request, phase] of [
        ['PUT', 'creating'],
        ['POST unshared/points', 'uploading'],
        ['PATCH unshared', 'finishing'],
    ]) {
        state.omitRevisionOn = request;
        await assert.rejects(command('ensure'), /Rebuild the local app/);
        assert.equal(saved().phase, phase);
        if (phase === 'uploading') assert.ok(saved().pendingThrough > saved().nextSeq);
    }
    delete state.omitRevisionOn;
    assert.equal((await run('ensure')).history.loop, 'finished');
    const before = readFileSync(path('.env.mark-state'));
    state.omitRevisionOn = 'GET unshared';
    await assert.rejects(command('ensure'), /Rebuild the local app/);
    assert.deepEqual(readFileSync(path('.env.mark-state')), before);
});

test('a 409 followed by a legacy snapshot leaves the saved revision and watermark intact', async (t) => {
    let pending;
    const { configure, manifest, path, origin, command, run, state } = await scenario(t, {
        respond(req) {
            if (req.url.includes('fields=seq')) pending = readFileSync(path('.env.mark-state'));
        },
    });
    configure();
    manifest();
    state.rollbackOnSecondBatch = true;
    state.omitGuardFields = ['has_sensors'];
    await assert.rejects(command('ensure'), /Rebuild the local app/);
    assert.equal(state.conflicts, 1);
    assert.equal(JSON.parse(pending)[origin].fixtures['out-and-back'].nextSeq, 500);
    assert.deepEqual(readFileSync(path('.env.mark-state')), pending);
    delete state.omitGuardFields;
    assert.equal((await run('ensure')).history['out-and-back'], 'uploaded');
});

test('repair settles an edited or missing replacement and releases the old route', async (t) => {
    for (const result of ['edited', 'missing']) {
        const { configure, manifest, path, origin, run, command, state } = await scenario(t, {
            respond(req) {
                if (result === 'missing' && state.replacing && req.method === 'PATCH')
                    state.fixtureTrips.delete(req.url.split('/')[3]);
            },
        });
        configure();
        manifest();
        await run('ensure');
        const saved = () => JSON.parse(readFileSync(path('.env.mark-state')))[origin].fixtures.private;
        const old = saved().uuid;
        state.fixtureTrips.delete(old);
        state.replacing = true;
        state.editBeforeFinish = result === 'edited';
        assert.equal((await run('repair')).history.private, result);
        const replacement = saved();
        assert.notEqual(replacement.uuid, old);
        assert.equal(replacement.phase, result);
        assert.equal(replacement.revision, undefined);
        assert.equal(replacement.pendingThrough, undefined);
        await assert.rejects(command('route'), /local terminal/);
    }
});

test('a lower server watermark rewinds only a proven multi-batch prefix', async (t) => {
    const { configure, manifest, path, origin, run, state } = await scenario(t);
    configure();
    manifest();
    state.rollbackOnSecondBatch = true;
    const result = await run('ensure');
    const record = JSON.parse(readFileSync(path('.env.mark-state')))[origin];
    const out = state.fixtureTrips.get(record.fixtures['out-and-back'].uuid);
    assert.equal(state.conflicts, 1);
    assert.ok(out.trip.next_seq > 500);
    assert.deepEqual(
        out.points.map(({ seq }) => seq),
        out.points.map((_, index) => index),
    );
    assert.equal(result.history['out-and-back'], 'uploaded');
});

test('the upload stops for an intervening removal or rename', async (t) => {
    const { configure, manifest, path, origin, run, command, state } = await scenario(t);
    configure();
    manifest();
    state.failAfter = 'POST unshared/points';
    await assert.rejects(command('ensure'), /did not finish the request/);
    const record = JSON.parse(readFileSync(path('.env.mark-state')))[origin];
    const loop = state.fixtureTrips.get(record.fixtures.loop.uuid);
    const before = loop.points.length;
    state.deleteBeforeBatch = true;
    state.editBeforeFinish = true;
    const result = await run('ensure');
    assert.equal(result.history.loop, 'edited');
    assert.equal(loop.trip.name, 'Developer edit');
    assert.equal(loop.points.length, before);
    const out = state.fixtureTrips.get(record.fixtures['out-and-back'].uuid);
    assert.equal(result.history['out-and-back'], 'edited');
    assert.ok(out.trip.next_seq >= 500);
    assert.equal(out.trip.ended_at_ms, undefined);
});

test('an interrupted upload keeps its original route available', async (t) => {
    const { configure, manifest, path, run, command, state } = await scenario(t);
    configure();
    manifest();
    state.failAfter = 'POST unshared/points';
    await assert.rejects(command('ensure'), /did not finish the request/);
    const route = path('.env.mark-route');
    const original = readFileSync(route);
    await assert.rejects(command('route'), /Finish or repair the incomplete fixtures/);
    writeFileSync(route, JSON.stringify([{ lat: 61.501, lon: 8.783 }]));
    await assert.rejects(command('reset'), /Restore the original route/);
    writeFileSync(route, original);
    assert.equal((await run('ensure')).history.loop, 'uploaded');
    await run('reset');
    await assert.rejects(command('route'), /reset is pending/);
    await command('reset', '--cancel');
    await assert.rejects(command('route'), /local terminal/);
});

test('a reset reserves all replacement IDs before persisting an irrevocable apply decision', async (t) => {
    const { configure, manifest, path, run, command, origin, state } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    await run('reset');
    const file = path('.env.mark-state');
    const contents = JSON.parse(readFileSync(file));
    const encoded = () => JSON.stringify(contents, null, 2) + '\n';
    contents[origin].padding = '';
    contents[origin].padding = 'x'.repeat(1024 * 1024 - Buffer.byteLength(encoded()) - 150);
    writeFileSync(file, encoded());
    await assert.rejects(command('reset', '--apply'), /exceeds its size limit/);
    assert.equal(state.deleted.size, 0);
    assert.equal(readFileSync(file, 'utf8'), encoded());
    await command('reset', '--cancel');
    assert.equal(JSON.parse(readFileSync(file))[origin].reset, undefined);
});

test('serialized Mark state overflow keeps the earlier private file readable', async (t) => {
    const { configure, manifest, path, run, command, origin } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const file = path('.env.mark-state');
    const state = JSON.parse(readFileSync(file));
    const entry = state[origin];
    entry.padding = 'x'.repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(state)) - 24);
    const before = JSON.stringify(state);
    writeFileSync(file, before);
    await assert.rejects(command('reset'), /exceeds its size limit/);
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal((await run('status')).status, 'ready');
});

async function selectRoute(cwd, replies) {
    // Mac's script command needs a real terminal on stdin, while CI runs with pipes.
    const harness = `
import json, os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
child = subprocess.Popen([sys.argv[1], 'bin/agent/dev-friend.mjs', 'route'], stdin=slave, stdout=slave, stderr=slave)
os.close(slave)
try:
    output = b''
    for prompt, reply in json.load(sys.stdin):
        deadline = time.monotonic() + 8
        while prompt.encode() not in output and time.monotonic() < deadline:
            if select.select([master], [], [], 0.1)[0]:
                try:
                    output += os.read(master, 4096)
                except OSError:
                    break
        if prompt.encode() not in output:
            raise RuntimeError('Expected a local waypoint prompt')
        output = b''
        os.write(master, (reply + '\\n').encode())
    # Drain the PTY after answering so the child can finish writing before it exits.
    deadline = time.monotonic() + 8
    while child.poll() is None and time.monotonic() < deadline:
        if select.select([master], [], [], 0.1)[0]:
            try:
                os.read(master, 4096)
            except OSError:
                break
    sys.exit(child.wait(timeout=max(0, deadline - time.monotonic())))
finally:
    if child.poll() is None:
        child.kill()
        child.wait()
    os.close(master)
`;
    const child = spawn('python3', ['-c', harness, process.execPath], {
        cwd,
        env: { ...process.env, ...agentDockerEnvironment(cwd) },
        stdio: ['pipe', 'ignore', 'inherit'],
        signal: AbortSignal.timeout(20000),
    });
    const done = once(child, 'close');
    child.stdin.end(JSON.stringify(replies));
    const [code] = await done;
    assert.equal(code, 0);
}

test('route checks the served app before prompting and only confirmed coordinates change the private file', async (t) => {
    const { configure, manifest, path, command, requests } = await scenario(t);
    configure();
    const route = path('.env.mark-route');
    const initial = readFileSync(route);
    await assert.rejects(command('route'), /no local build/);
    manifest('assets/wrong.js');
    await assert.rejects(command('route'), /does not match the served build/);
    assert.deepEqual(readFileSync(route), initial);
    assert.ok(requests.every((request) => request === '/rediger-kart'));
    manifest();

    const centre = markTestWaypoints[0];
    const enter = [
        ['Waypoint: ', `${centre.lat}, ${centre.lon}`],
        ['blank to preview', ''],
    ];
    await selectRoute(path('.'), [...enter, ['Save this route?', 'n']]);
    assert.deepEqual(readFileSync(route), initial);
    await selectRoute(path('.'), [...enter, ['Save this route?', 'y']]);
    assert.deepEqual(JSON.parse(readFileSync(route)), [centre]);
    assert.equal(statSync(route).mode & 0o777, 0o600);
    assert.equal(existsSync(path('.env.agent-mcp')), false);

    mkdirSync(path('gpx'));
    const track = [...markTestWaypoints, centre].map(({ lat, lon }) => `<trkpt lat="${lat}" lon="${lon}"/>`).join('');
    writeFileSync(path('gpx/Trollstien.gpx'), `<gpx><trk><trkseg>${track}</trkseg></trk></gpx>`);
    await selectRoute(path('.'), [
        ['Waypoint: ', 'default'],
        ['Save this route?', 'y'],
    ]);
    assert.equal(existsSync(route), false);
});

test('resuming an upload requires the same row and can advance only through the pending batch', async (t) => {
    for (const change of ['sensors', 'oversized', 'new-generation', 'ahead-of-pending']) {
        const { configure, manifest, path, origin, run, command, state } = await scenario(t);
        configure();
        manifest();
        state.failAfter = 'POST unshared/points';
        state.failOnlyFullBatch = true;
        await assert.rejects(command('ensure'), /did not finish the request/);
        const fixture = JSON.parse(readFileSync(path('.env.mark-state')))[origin].fixtures['out-and-back'];
        const saved = state.fixtureTrips.get(fixture.uuid);
        assert.equal(fixture.pendingThrough, 500);
        assert.equal(saved.points.length, 500);
        if (change === 'sensors') {
            saved.points[4].charging = false;
        } else if (change === 'oversized') {
            saved.oversized = true;
            saved.points.length = saved.trip.next_seq = saved.trip.totals.point_count = 50_000;
        } else if (change === 'new-generation') {
            saved.reincarnated = 'new-row';
        } else {
            const points = markFixes('out-and-back', waypointLoop(markTestWaypoints), fixture.reservedAt);
            saved.points.push(points[500]);
            saved.trip.next_seq++;
            saved.trip.totals.point_count++;
        }
        const remaining = await run('ensure');
        assert.equal(remaining.history['out-and-back'], 'edited');
        assert.equal(saved.trip.ended_at_ms, undefined);
        if (change === 'oversized') await assert.rejects(command('route'), /local terminal/);
    }
});

test('the CLI and MCP report a partial demo when the second grant is throttled', async (t) => {
    let attempts = 0;
    const { configure, manifest, command, requests, path } = await scenario(t, {
        respond(req, res) {
            if (req.url === '/account/friends') {
                tripReply(res, 200, {
                    friendships: [
                        { id: 12, user: { username: 'walk_peer' }, state: 'accepted', direction: 'incoming' },
                    ],
                });
            } else if (req.url.includes('/friend-share/12')) {
                if (req.method === 'GET') tripReply(res, 200, { share: null });
                else if (++attempts === 1)
                    tripReply(res, 201, {
                        share: {
                            id: '00000000-0000-4000-8000-000000000001',
                            version: '8',
                            hide_ends_m: 200,
                            gpx: false,
                        },
                    });
                else res.writeHead(429, { 'Retry-After': '37' }).end('must-stay-private');
            } else return false;
            return true;
        },
    });
    configure();
    manifest();
    function partial(result) {
        assert.equal(result.status, 'incomplete');
        assert.equal(result.relationship, 'accepted');
        assert.equal(result.friendship, 'kept');
        assert.deepEqual(result.shares, { loop: 'created', 'out-and-back': 'pending' });
        assert.match(result.next, /429.*Retry after 37 seconds/);
    }
    await assert.rejects(command('demo', '--peer=walk_peer'), (error) => {
        assert.equal(error.code, 1);
        partial(JSON.parse(error.stdout));
        assert.doesNotMatch(error.stdout + error.stderr, /must-stay-private/);
        return true;
    });
    assert.equal(attempts, 2);
    assert.ok(requests.at(-1).endsWith('/friend-share/12'));

    // The stub gives the same two replies to a second caller on the same fixture setup.
    attempts = 0;
    const call = await markStdio(t, path('.'));
    const reply = await call('dev_friend', { action: 'demo', peer: 'walk_peer' });
    assert.equal(reply.isError, true);
    partial(reply.result);
    assert.doesNotMatch(reply.text, /must-stay-private|turlink_session|https?:\/\/|[\da-f]{8}-[\da-f]{4}-/);
    assert.equal(attempts, 2);
});

test('early peer errors retain verified setup progress and distinguish a stopped, refused or uncertain write', async (t) => {
    let mode = 'read-failure';
    const { configure, manifest, path, origin, requests } = await scenario(t, {
        respond(req, res) {
            if (req.url === '/account/friends') {
                if (mode === 'read-failure') res.writeHead(500).end('private server reply');
                else {
                    if (mode === 'guard') configure(origin, 'production');
                    const friendships =
                        mode === 'refused'
                            ? []
                            : [{ id: 12, user: { username: 'walk_peer' }, state: 'pending', direction: 'incoming' }];
                    tripReply(res, 200, { friendships });
                }
            } else if (req.url === '/account/friends/conditional') {
                assert.equal(mode, 'refused');
                res.writeHead(429, { 'Retry-After': '37' }).end('private server reply');
            } else if (req.url === '/account/friends/12/conditional/accept') {
                assert.equal(mode, 'lost');
                res.destroy();
            } else return false;
            return true;
        },
    });
    configure();
    manifest();
    const call = await markStdio(t, path('.'));
    const demo = () => call('dev_friend', { action: 'demo', peer: 'walk_peer' });
    const initial = await demo();
    assert.equal(initial.isError, true);
    assert.equal(initial.result.outcome, 'incomplete');
    assert.equal(initial.result.created, true);
    assert.equal(initial.result.stateCreated, true);
    assert.equal(initial.result.mutation, 'not-sent');
    assert.equal(initial.result.fixtureCountsSource, 'observed');
    assert.deepEqual(initial.result.fixtureCounts, { uploaded: 3 });
    assert.doesNotMatch(initial.text, /private server reply/);
    assert.equal(requests.at(-1), '/account/friends');

    mode = 'guard';
    const blocked = await demo();
    assert.equal(blocked.isError, true);
    assert.equal(blocked.result.mutation, 'not-sent');
    assert.equal(blocked.result.relationship, 'incoming');
    assert.equal(requests.at(-1), '/account/friends');
    configure();

    mode = 'refused';
    const refused = await demo();
    assert.equal(refused.isError, true);
    assert.equal(refused.result.mutation, 'refused');
    assert.equal(refused.result.relationship, 'absent');
    assert.match(refused.result.next, /Retry after 37 seconds/);
    assert.doesNotMatch(refused.text, /private server reply/);

    mode = 'lost';
    const lost = await demo();
    assert.equal(lost.isError, true);
    assert.equal(lost.result.mutation, 'indeterminate');
    assert.equal(lost.result.relationship, 'incoming');
    assert.match(lost.result.next, /The write may have succeeded/);
    assert.deepEqual(lost.result.fixtureCounts, { finished: 3 });
    assert.equal(requests.at(-1), '/account/friends/12/conditional/accept');
    assert.ok(!requests.some((path) => path.includes('/friend-share/')));
});

test('MCP detects a replaced trip core before generating later fixtures and keeps status available', async (t) => {
    let corePath;
    let replaced = false;
    let validCore;
    const { configure, manifest, path, state, requests } = await scenario(t, {
        respond(req) {
            if (!replaced && req.method === 'PATCH' && req.url.includes('/unshared?')) {
                // Replace the file between the first fixture's finish and generation of the second.
                writeFileSync(corePath + '.tmp', validCore);
                renameSync(corePath + '.tmp', corePath);
                replaced = true;
            }
            return false;
        },
    });
    configure();
    manifest();
    corePath = path('resources/wasm/turlink_core.wasm');
    validCore = readFileSync(corePath);
    const call = await markStdio(t, path('.'));
    const act = (action) => call('dev_friend', { action });
    const interrupted = await call('dev_friend', { action: 'demo', peer: 'walk_peer' });
    assert.equal(interrupted.isError, true);
    assert.match(interrupted.result.error, /trip core changed during setup/);
    assert.equal(interrupted.result.stage, 'setup');
    assert.equal(interrupted.result.created, true);
    assert.equal(interrupted.result.stateCreated, true);
    assert.equal(interrupted.result.historyComplete, false);
    assert.deepEqual(interrupted.result.history, { loop: 'uploaded' });
    assert.deepEqual(interrupted.result.fixtureCounts, { uploaded: 1 });
    assert.equal(interrupted.result.fixtureCountsSource, 'observed');
    assert.equal(interrupted.result.mutation, 'not-sent');
    assert.equal(interrupted.result.httpRequests, requests.length);
    assert.match(interrupted.result.next, /"peer":"walk_peer".*ensure to resume setup/);
    assert.ok(!requests.includes('/account/friends'));
    assert.equal(state.fixtureTrips.size, 1);

    writeFileSync(corePath, 'incomplete build');
    const status = await act('status');
    assert.equal(status.isError, false);
    assert.deepEqual(status.result.fixtureCounts, { finished: 1, reserved: 2 });
    assert.match((await act('ensure')).result.error, /load the trip core/);
    writeFileSync(corePath, validCore);
    const resumed = await act('ensure');
    assert.equal(resumed.isError, false);
    assert.deepEqual(resumed.result.fixtureCounts, { finished: 1, uploaded: 2 });
});
