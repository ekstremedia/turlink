/** Deterministic fixture fixes and their horizontal GPX input, using test-map geometry. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import {
    markDistance,
    markFixes,
    markGpxGeometry,
    markRouteNames,
    markRoutePreview,
    openMarkWalkRoute,
    waypointLoop,
} from '../bin/agent/mark-route.mjs';
import { markTestWaypoints } from './browser/mark-fixture.ts';

const clock = '2026-12-18T03:00:00.000Z';
const close = (actual, target, tolerance) => assert.ok(Math.abs(actual - target) < tolerance);
const length = (points) =>
    points.slice(1).reduce((sum, fix, index) => sum + (fix.new_segment ? 0 : markDistance(points[index], fix)), 0);

test('leg distances match the trip core exactly, including across the date line', async () => {
    const { instance } = await WebAssembly.instantiate(readFileSync('resources/wasm/turlink_core.wasm'), {});
    for (const [a, b] of [
        markTestWaypoints,
        [
            { lat: 61.2, lon: 179.999 },
            { lat: 61.21, lon: -179.999 },
        ],
    ])
        assert.equal(markDistance(a, b), instance.exports.tl_distance(a.lat, a.lon, b.lat, b.lon));
});

test('all three walks use pinned UTC days, five-second fixes, and an exact endpoint', () => {
    const loop = waypointLoop(markTestWaypoints);
    const walks = ['loop', 'out-and-back', 'private'].map((walk) => markFixes(walk, loop, clock));
    for (const [index, points] of walks.entries()) {
        const day = [17, 15, 11][index];
        assert.equal(points[0].t, Date.UTC(2026, 11, day, 14));
        for (let i = 0; i < points.length; i++) {
            assert.equal(points[i].seq, i);
            if (i === 0) continue;
            assert.equal(points[i].t - points[i - 1].t, points[i].new_segment ? 120_000 : 5_000);
        }
    }
    const [life, swing, detour] = walks;
    close(length(life), 2400, 25);
    close(length(swing), 4000, 25);
    close(length(detour), 300, 2);
    assert.deepEqual(life, markFixes('loop', loop, clock));
    assert.deepEqual(life.at(-1), { ...life.at(-1), ...loop.at(-1) });
    assert.ok(markDistance(life[10], swing[10]) < 4);
    const gap = swing.findIndex((point) => point.new_segment);
    assert.ok(gap > 0 && swing.filter((point) => point.new_segment).length === 1);
    assert.equal(markDistance(swing[gap], swing[gap - 1]), 0);
    close(markDistance(swing[0], swing.at(-1)), 0, 0.0001);
    assert.ok(detour.every((point) => life.every((old) => point.lat < old.lat)));
    assert.ok(Math.max(...swing.map((point) => point.ele)) - Math.min(...swing.map((point) => point.ele)) > 20);
});

test('waypoints are bounded and a centre creates a nearby closed loop with a private preview', () => {
    const centre = markTestWaypoints[0];
    const loop = waypointLoop([centre]);
    for (const point of loop) close(markDistance(centre, point), 500, 2);
    assert.deepEqual(loop[0], loop.at(-1));
    const preview = markRoutePreview(loop);
    assert.match(preview, /S marks the start/);
    assert.match(preview, /·/);
    assert.ok(!preview.includes(String(centre.lat)));
    for (const invalid of [
        [],
        [centre, markTestWaypoints[1]],
        [{ lat: 95, lon: 0 }],
        [{ lat: NaN, lon: 0 }],
        [{ lat: 80, lon: 181 }],
        [centre, { lat: centre.lat + 0.04, lon: centre.lon }, markTestWaypoints[1]],
        [...Array(4).fill(centre)],
        [...markTestWaypoints, centre, centre],
    ]) {
        assert.throws(() => waypointLoop(invalid), /nearby public waypoints/);
    }
});

test('private waypoint metadata never enters a generated fix or its route fingerprint', () => {
    const decorated = markTestWaypoints.map((point) => ({
        ...point,
        seq: 77,
        t: 1,
        ele: 50,
        speed: 99,
        note: 'ignored',
    }));
    const expected = waypointLoop(markTestWaypoints);
    const actual = waypointLoop(decorated);
    assert.deepEqual(actual, expected);
    assert.deepEqual(markFixes('loop', actual, clock), markFixes('loop', expected, clock));
});

test('the GPX parser uses only horizontal track geometry and refuses a segment gap', () => {
    const loop = waypointLoop(markTestWaypoints);
    const gpx = (elevation, stamp, split) =>
        Buffer.from(
            '<gpx version="1.1" creator="Test"><metadata><name>Ignored</name></metadata><trk><trkseg>' +
                loop
                    .map(
                        ({ lat, lon }, index) =>
                            (split && index === 2 ? '</trkseg><trkseg>' : '') +
                            `<trkpt lat="${lat}" lon="${lon}"><ele>${elevation}</ele><time>${stamp}</time></trkpt>`,
                    )
                    .join('') +
                '</trkseg></trk></gpx>',
        );
    const first = markGpxGeometry(gpx(984, '2020-11-01T11:00:00Z', false));
    const second = markGpxGeometry(gpx(17, '2023-05-02T12:00:00Z', false));
    assert.deepEqual(first, loop);
    assert.deepEqual(second, loop);
    assert.throws(() => markGpxGeometry(gpx(17, '2023-05-02T12:00:00Z', true)), /continuous walking loop/);
});

const examples = Object.entries(markRouteNames).filter(([, path]) => path);
const refused = /Could not open this Mark route/;

/** An empty checkout with the trip core and the examples, and the test's working directory moved into it. */
function otherCheckout(t) {
    const from = process.cwd();
    const cwd = mkdtempSync(resolve(tmpdir(), 'mark-route-'));
    for (const dir of ['gpx', 'resources/wasm']) mkdirSync(resolve(cwd, dir), { recursive: true });
    for (const path of ['resources/wasm/turlink_core.wasm', ...examples.map(([, path]) => path)])
        copyFileSync(path, resolve(cwd, path));
    process.chdir(cwd);
    t.after(() => {
        process.chdir(from);
        rmSync(cwd, { recursive: true, force: true });
    });
    return from;
}

/** A worktree mounted without the repository it belongs to: its `.git` names a directory that is not there. */
const detach = () => writeFileSync('.git', 'gitdir: /nowhere/.git/worktrees/mounted\n');

test('a worktree mounted without its history reads each checked-out example', (t) => {
    const committed = examples.map(([name]) => openMarkWalkRoute(name).hash);
    otherCheckout(t);
    detach();
    assert.deepEqual(
        examples.map(([name]) => openMarkWalkRoute(name).hash),
        committed,
    );
    assert.throws(() => openMarkWalkRoute('gpx/Svellingen.gpx'), /named Mark route/);
});

test('a checked-out example is refused through a link, past its size or as anything but a file', (t) => {
    const repository = otherCheckout(t);
    detach();
    const [name, path] = examples[0];
    const bytes = readFileSync(path);
    const opened = openMarkWalkRoute(name).hash;

    rmSync(path);
    symlinkSync(resolve(repository, path), path);
    assert.throws(() => openMarkWalkRoute(name), refused);
    rmSync(path);
    // Still a route the core reads: only its size is wrong.
    writeFileSync(path, Buffer.concat([bytes, Buffer.alloc(1024 * 1024, '\n')]));
    assert.throws(() => openMarkWalkRoute(name), refused);
    rmSync(path);
    mkdirSync(path);
    assert.throws(() => openMarkWalkRoute(name), refused);
    rmSync('gpx', { recursive: true });
    symlinkSync(resolve(repository, 'gpx'), 'gpx');
    assert.throws(() => openMarkWalkRoute(name), refused);
    rmSync('gpx');
    mkdirSync('gpx');
    writeFileSync(path, bytes);
    assert.equal(openMarkWalkRoute(name).hash, opened);
});

test('where Git opens the checkout only its committed example is a route', (t) => {
    otherCheckout(t);
    const [[name, path], [otherName, otherPath]] = examples;
    const git = (...args) => execFileSync('git', args, { stdio: 'ignore' });
    git('init', '--quiet');
    git('add', path);
    git(
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        'commit',
        '--quiet',
        '-m',
        'example',
    );
    const committed = openMarkWalkRoute(name).hash;
    copyFileSync(otherPath, path);
    assert.equal(openMarkWalkRoute(name).hash, committed, 'an edited file changed the route');
    assert.throws(() => openMarkWalkRoute(otherName), refused, 'a file that was never committed was read');
});

test('where Git cannot read its history a checked-out example is a route only as Git knows it', (t) => {
    otherCheckout(t);
    const [[name, path], [otherName, otherPath]] = examples;
    const bytes = readFileSync(path);
    const git = (...args) =>
        execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    git('init', '--quiet');
    git('add', path);
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
    git(...identity, '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'example');
    const committed = openMarkWalkRoute(name).hash;
    const lose = (id) => rmSync(`.git/objects/${id.slice(0, 2)}/${id.slice(2)}`, { force: true });
    const known = () => {
        writeFileSync(path, bytes);
        assert.equal(openMarkWalkRoute(name).hash, committed);
        copyFileSync(otherPath, path);
        assert.throws(() => openMarkWalkRoute(name), refused, 'an edited file was read');
        assert.throws(() => openMarkWalkRoute(otherName), refused, 'a file Git does not know was read');
    };

    // Docker Desktop refuses to read the hardlinks a clone of a local folder shares with it. The example's
    // own object first; then all of them, which Git reports as an example that was never committed.
    lose(git('rev-parse', `HEAD:${path}`));
    known();
    git('add', otherPath);
    assert.throws(() => openMarkWalkRoute(otherName), refused, 'a file that was never committed was read');
    git('rm', '--quiet', '--cached', otherPath);
    rmSync('.git/objects', { recursive: true });
    mkdirSync('.git/objects');
    known();
});
