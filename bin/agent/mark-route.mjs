/** Build the simulated walk shapes from a private waypoint file or the bundled DEV GPX. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { LocalSessionError, privateFile } from './session.mjs';

const file = '.env.mark-route';
const coreFile = 'resources/wasm/turlink_core.wasm';
const radians = Math.PI / 180;
const metresPerDegree = 6_371_008.8 * radians;
const lonDifference = (a, b) => ((b - a + 540) % 360) - 180;
const wrap = (lon) => lonDifference(0, lon);
const interpolate = (a, b, fraction) => ({
    lat: a.lat + (b.lat - a.lat) * fraction,
    lon: wrap(a.lon + lonDifference(a.lon, b.lon) * fraction),
});
const offset = (point, east, north) => ({
    lat: point.lat + north / metresPerDegree,
    lon: wrap(point.lon + east / (metresPerDegree * Math.cos(point.lat * radians))),
});

function invalidRoute() {
    return new LocalSessionError('Choose nearby public waypoints forming a continuous walking loop.');
}

// Route generation and GPX parsing share one core. Read-only status never loads it.
let loadedCore;
function coreVersion() {
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(coreFile, { bigint: true });
    return [dev, ino, size, mtimeNs, ctimeNs].join(':');
}

function routeCore() {
    try {
        const version = coreVersion();
        if (loadedCore?.version === version) return loadedCore.exports;
        const bytes = readFileSync(coreFile);
        if (coreVersion() !== version) throw new Error('The trip core changed during the read.');
        const module = new WebAssembly.Module(bytes);
        const exports = new WebAssembly.Instance(module).exports;
        if (typeof exports.tl_distance !== 'function') throw new Error('The trip core has no distance function.');
        loadedCore = { version, exports };
        return exports;
    } catch {
        throw new LocalSessionError('Could not load the trip core. Run npm run build:wasm.');
    }
}

/** Measure a leg with the same distance function as the stored trip. */
export function markDistance(a, b) {
    return distance(routeCore(), a, b);
}

function distance(core, a, b) {
    return core.tl_distance(a.lat, a.lon, b.lat, b.lon);
}

function polyline(points, core) {
    const distances = [0];
    for (let i = 1; i < points.length; i++) {
        distances.push(distances[i - 1] + distance(core, points[i - 1], points[i]));
    }
    return { points, distances, length: distances.at(-1) };
}

function validPoint(point) {
    return (
        Number.isFinite(point?.lat) &&
        Math.abs(point.lat) <= 85 &&
        Number.isFinite(point.lon) &&
        Math.abs(point.lon) <= 180
    );
}

/** Close and validate nearby waypoints, or build a loop 500 metres from a single centre. */
export function waypointLoop(waypoints, core) {
    if (
        !Array.isArray(waypoints) ||
        waypoints.length < 1 ||
        waypoints.length > 64 ||
        !waypoints.every(validPoint) ||
        waypoints.length === 2
    )
        throw invalidRoute();
    core ??= routeCore();
    const centre = waypoints[0];
    const points =
        waypoints.length === 1
            ? Array.from({ length: 12 }, (_, i) => {
                  const angle = (i * 2 * Math.PI) / 12;
                  return offset(centre, 500 * Math.cos(angle), 500 * Math.sin(angle));
              })
            : waypoints.map(({ lat, lon }) => ({ lat, lon }));
    if (points.some((point) => !validPoint(point) || distance(core, centre, point) > 3000)) throw invalidRoute();
    const last = points.at(-1);
    const loop = distance(core, last, points[0]) < 0.01 ? points : [...points, points[0]];
    const path = polyline(loop, core);
    if (
        path.length < 600 ||
        path.length > 12000 ||
        path.distances.slice(1).some((distance, i) => {
            const leg = distance - path.distances[i];
            return leg < 1 || leg > 1500;
        })
    )
        throw invalidRoute();
    return loop;
}

/** Read only the horizontal track columns of the existing GPX core's response. */
export function markGpxGeometry(bytes, core = routeCore(), requireLoop = true) {
    const pointer = core.tl_alloc(bytes.byteLength) >>> 0;
    new Uint8Array(core.memory.buffer, pointer, bytes.byteLength).set(bytes);
    const length = core.tl_open(pointer, bytes.byteLength) >>> 0;
    const answer = JSON.parse(
        new TextDecoder().decode(new Uint8Array(core.memory.buffer, core.tl_answer() >>> 0, length)),
    );
    if (!answer.ok || answer.line !== 'track' || answer.pointCount < 2 || answer.starts.some((at) => at > 0))
        throw invalidRoute();
    const { lat, lon } = answer.columns;
    const lats = new Float64Array(core.memory.buffer, lat.at, lat.len);
    const lons = new Float64Array(core.memory.buffer, lon.at, lon.len);
    const points = Array.from(lats, (lat, index) => ({ lat, lon: lons[index] }));
    const path = polyline(points, core);
    if (
        points.some((point) => !validPoint(point)) ||
        path.length < 600 ||
        path.length > 12000 ||
        path.distances.slice(1).some((distance, i) => distance - path.distances[i] > 1500) ||
        (requireLoop && distance(core, points[0], points.at(-1)) > 100)
    )
        throw invalidRoute();
    return points;
}

function defaultLoop(core) {
    try {
        return markGpxGeometry(readFileSync(markRouteNames[defaultMarkRoute]), core);
    } catch {
        throw new LocalSessionError(
            'Could not read the default DEV route. Check the example GPX and run npm run build:wasm.',
        );
    }
}

/** Read the effective loop and fingerprint only the coordinates used by the fixture generator. */
export function markRoute() {
    const saved = privateFile(file, 8192);
    const core = routeCore();
    let loop;
    if (saved) {
        try {
            loop = waypointLoop(JSON.parse(saved), core);
        } catch {
            throw new LocalSessionError('The private Mark route is invalid. Run make mark-route to choose it again.');
        }
    } else loop = defaultLoop(core);
    return { loop, hash: createHash('sha256').update(JSON.stringify(loop)).digest('hex'), core };
}

/** The example Mark walks unless another is named, and the loop of his finished walks. */
export const defaultMarkRoute = 'trollstien';

/** Route names accepted by the active walk. The values are tracked example blobs. */
export const markRouteNames = {
    svellingen: 'gpx/Svellingen.gpx',
    terjerunden: 'gpx/Terjerunden.gpx',
    trollstien: 'gpx/Trollstien.gpx',
    configured: null,
};

const exampleLimit = 1024 * 1024;

/** Ended after 30 seconds: git reads one small file here, and one that never answered held `npm test` for ever. */
const git = (args, input) =>
    execFileSync('git', args, { input, maxBuffer: exampleLimit, stdio: ['pipe', 'pipe', 'ignore'], timeout: 30_000 });

/**
 * The bytes of one of the examples above. Git's committed copy is read, so that an edited file cannot change a
 * route. The checked-out file is read instead where Git cannot open the checkout at all, as in Docker with a
 * worktree mounted and its history outside the mount, and where it can but cannot read that copy (`sameAsGits`).
 */
function exampleGpx(pathName) {
    try {
        return git(['cat-file', 'blob', 'HEAD:' + pathName]);
    } catch (error) {
        try {
            git(['rev-parse', '--git-dir']);
        } catch {
            return exampleFile(pathName);
        }
        const bytes = exampleFile(pathName);
        // Git opens the checkout and knows no such example: the file there is not one.
        if (!sameAsGits(pathName, bytes)) throw error;
        return bytes;
    }
}

/**
 * Whether these are the bytes Git has committed as `pathName`, for a checkout whose objects it cannot read: Docker
 * Desktop refuses the hardlinks that a clone of a local folder shares with it. Git's message does not tell
 * that from a file never committed, so the ids are compared: the one in HEAD's tree, or in the index, which is the
 * clone's own, where the tree cannot be read either.
 */
function sameAsGits(pathName, bytes) {
    // Resolved from the refs alone. Without a commit there is no example.
    git(['rev-parse', '--verify', 'HEAD']);
    let entry;
    try {
        entry = git(['ls-tree', '-z', 'HEAD', '--', pathName]);
    } catch {
        entry = git(['ls-files', '--stage', '-z', '--', pathName]);
    }
    const id = git(['hash-object', '--stdin'], bytes).toString().trim();
    return entry.toString().split('\t')[0].split(' ').includes(id);
}

/** A regular file at exactly this place in the checkout, reached through no link and no larger than a blob may be. */
function exampleFile(pathName) {
    const path = resolve(realpathSync('.'), pathName);
    if (realpathSync(path) !== path) throw new Error('The example is reached through a link.');
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > exampleLimit) throw new Error('The example is not a bounded regular file.');
        return readFileSync(fd);
    } finally {
        closeSync(fd);
    }
}

/** Read one bounded public example, or the configured private route, without taking a path input. */
export function openMarkWalkRoute(key) {
    if (!Object.hasOwn(markRouteNames, key)) throw new LocalSessionError('Choose a named Mark route.');
    const core = routeCore();
    const saved = key === 'configured' && privateFile(file, 8192);
    const pathName = markRouteNames[key] ?? markRouteNames[defaultMarkRoute];
    let points;
    try {
        points = saved ? waypointLoop(JSON.parse(saved), core) : markGpxGeometry(exampleGpx(pathName), core, false);
    } catch {
        throw new LocalSessionError(
            'Could not open this Mark route. Use a bounded continuous example or run make mark-route.',
        );
    }
    const path = polyline(points, core);
    return {
        lengthMm: Math.round(path.length * 1000),
        at: (mm) => (mm >= Math.round(path.length * 1000) ? points.at(-1) : pointAt(path, mm / 1000)),
        hash: createHash('sha256').update(JSON.stringify(points)).digest('hex'),
    };
}

/** Draw a local, unlabelled grid of the loop, including paths between sparse waypoints. */
export function markRoutePreview(points) {
    const { length } = polyline(points, routeCore());
    const coords = points.map(({ lat, lon }) => ({
        x: lonDifference(points[0].lon, lon) * Math.cos(points[0].lat * radians),
        y: lat,
    }));
    const west = Math.min(...coords.map(({ x }) => x));
    const north = Math.max(...coords.map(({ y }) => y));
    const width = Math.max(...coords.map(({ x }) => x)) - west;
    const height = north - Math.min(...coords.map(({ y }) => y));
    const scale = Math.max(width / 38, height / 11);
    const grid = Array.from({ length: 12 }, () => Array(39).fill(' '));
    const at = ({ x, y }) => [Math.round((x - west) / scale), Math.round((north - y) / scale)];
    for (let i = 1; i < coords.length; i++) {
        const [x, y] = at(coords[i - 1]);
        const [endX, endY] = at(coords[i]);
        const steps = Math.max(Math.abs(endX - x), Math.abs(endY - y), 1);
        for (let step = 0; step <= steps; step++) {
            grid[Math.round(y + ((endY - y) * step) / steps)][Math.round(x + ((endX - x) * step) / steps)] = '·';
        }
    }
    const [startX, startY] = at(coords[0]);
    grid[startY][startX] = 'S';
    return [
        'Simulated loop · north up · S marks the start',
        ...grid.map((row) => row.join('').trimEnd()),
        `About ${Math.round(length)} m`,
    ].join('\n');
}

/** Prompt in a local terminal and preview the proposed loop before updating the private file. */
export async function chooseMarkRoute(replace) {
    if (!stdin.isTTY || !stdout.isTTY) throw new LocalSessionError('Run make mark-route in a local terminal.');
    privateFile(file, 8192);
    const terminal = createInterface({ input: stdin, output: stdout });
    // A closed terminal leaves readline's pending question unanswered. Treat EOF and Ctrl-C as cancellation.
    const closed = new AbortController();
    terminal.once('close', () => closed.abort());
    const ask = (prompt) => terminal.question(prompt, { signal: closed.signal });
    try {
        stdout.write('Use points on a public path for the simulated walks. One point generates a loop.\n');
        stdout.write(
            'Enter latitude, longitude for each waypoint, then a blank line. Enter default to restore the example loop.\n',
        );
        const points = [];
        let answer = (await ask('Waypoint: ')).trim();
        const useDefault = answer === 'default';
        while (answer && !useDefault) {
            const match = /^([+-]?\d+(?:\.\d+)?)(?:\s*,\s*|\s+)([+-]?\d+(?:\.\d+)?)$/.exec(answer);
            if (!match || points.length === 64) throw invalidRoute();
            const [, lat, lon] = match;
            points.push({ lat: Number(lat), lon: Number(lon) });
            answer = (await ask('Waypoint (blank to preview): ')).trim();
        }
        if (!useDefault && points.length === 0) return { status: 'cancelled' };
        const loop = useDefault ? defaultLoop() : waypointLoop(points);
        stdout.write(markRoutePreview(loop) + '\n');
        if ((await ask('Save this route? [y/N] ')).trim().toLowerCase() !== 'y') return { status: 'cancelled' };
        await replace(file, useDefault ? undefined : JSON.stringify(points) + '\n');
        return {
            status: 'saved',
            next: 'Run make mark for new fixtures, or make mark-reset to preview replacing history.',
        };
    } catch (error) {
        if (closed.signal.aborted) return { status: 'cancelled' };
        throw error;
    } finally {
        terminal.close();
    }
}

function pointAt(path, distance) {
    if (distance === 0) return path.points[0];
    if (distance >= path.length) return path.points.at(-1);
    let left = 1;
    let right = path.points.length - 1;
    while (left < right) {
        const middle = Math.floor((left + right) / 2);
        if (path.distances[middle] >= distance) right = middle;
        else left = middle + 1;
    }
    const start = path.distances[right - 1];
    return interpolate(
        path.points[right - 1],
        path.points[right],
        (distance - start) / (path.distances[right] - start),
    );
}

function walkShapes(loop, core) {
    // Follow a stretch of the loop, then take a different leg and retrace it after a pause.
    const path = polyline(loop, core);
    const shared = path.points.filter((_, i) => path.distances[i] < 600);
    shared.push(pointAt(path, 600));
    const out = [...shared, offset(shared.at(-1), 0, 2000 - polyline(shared, core).length)];
    const south = Math.min(...loop.map(({ lat }) => lat), ...out.map(({ lat }) => lat));
    const start = offset({ lat: south, lon: loop[0].lon }, 0, -500);
    return {
        loop: [loop],
        'out-and-back': [out, out.toReversed()],
        private: [[start, offset(start, 300, 0)]],
    };
}

/** The known synthetic walks, oldest offset measured from the first setup's UTC day. */
export const markWalks = {
    loop: { name: 'Skog og mark', daysAgo: 1, seed: 1847 },
    'out-and-back': { name: 'Fram og tilbake', daysAgo: 3, seed: 1951 },
    private: { name: 'For meg selv', daysAgo: 7, seed: 2039 },
};

/** Generate strictly increasing five-second fixes with one pause between the out-and-back legs. */
export function markFixes(fixture, loop, initializedAt, expectedCore) {
    const core = routeCore();
    if (expectedCore && core !== expectedCore)
        throw new LocalSessionError('The trip core changed during setup. Retry with the current build.');
    const { daysAgo, seed } = markWalks[fixture];
    const day = 86_400_000;
    let t = Math.floor(Date.parse(initializedAt) / day) * day + 14 * 3_600_000 - daysAgo * day;
    let rng = seed;
    const points = [];

    for (const shape of walkShapes(loop, core)[fixture]) {
        const path = polyline(shape, core);
        let distance = 0;
        const returning = points.length > 0;
        let newSegment = returning;
        if (newSegment) t += 120_000;
        while (true) {
            const along = returning ? path.length - distance : distance;
            const ele = Number((84 + 15 * Math.sin(along / 175) + 7 * Math.sin(along / 61)).toFixed(2));
            points.push({
                seq: points.length,
                t,
                ...pointAt(path, distance),
                ele,
                ...(newSegment && { new_segment: true }),
            });
            if (distance === path.length) break;
            rng = (Math.imul(1664525, rng) + 1013904223) >>> 0;
            const pace = 1.4 + 0.12 * Math.sin(points.length / 9) + (rng / 2 ** 32 - 0.5) * 0.1;
            distance = Math.min(path.length, distance + 5 * pace);
            t += 5000;
            newSegment = false;
        }
    }
    return points;
}
