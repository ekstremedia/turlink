/**
 * Makes every synthetic GPX file the tests and the measurements use,
 * and `manifest.json`, which says what is true of each file.
 *
 *     npm run fixtures                          write the committed files and the manifest
 *     node tests/fixtures/generate.mjs --only big      the 100,000-point track (git-ignored)
 *     node tests/fixtures/generate.mjs --out DIR       write under DIR instead of the repository
 *
 * Everything here is invented. Nothing is taken from a real track or a real person. The anchors
 * (the start of each file) were chosen from general knowledge of Jotunheimen and the paths are
 * random walks from them; the only place names are the deliberate ones, Jotunheimen and Gjende.
 *
 * The same seed always gives the same bytes, on any machine:
 *   - every fixture draws from its own PRNG, seeded from `SEED` and the fixture's name, so adding
 *     or changing one fixture never changes another;
 *   - the start time is a fixed instant, never the clock;
 *   - numbers are written with `toFixed` (6 decimals for coordinates, 1 for heights), which does
 *     not depend on the platform's locale; and the maths uses only functions V8 computes itself
 *     (sin, cos, asin, sqrt), never `Math.pow` with a fractional exponent.
 * `tests/fixtures.test.mjs` regenerates in memory and compares byte for byte with what is committed.
 *
 * Distances are great-circle (haversine) metres on a sphere of radius 6,371,008.8 m, summed along
 * each segment and never across a gap, from the coordinates as written. WGS84 differs from this
 * sphere at 61.5 N by about 0.2 % along a meridian and about 0.4 % along a parallel. The 0.1 %
 * `distanceToleranceM` applies only to spherical haversine on this radius: a core that uses an
 * ellipsoid or another radius needs a tolerance of its own.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The repository root, so paths in the manifest are relative to it. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
/** Where the manifest lives, relative to the repository root. */
export const MANIFEST_PATH = 'tests/fixtures/manifest.json';

/** Change this and every fixture changes; it exists so the whole set can be re-rolled in one place. */
const SEED = 20260101;

const EARTH_RADIUS_M = 6371008.8;
const METRES_PER_DEGREE_LAT = (EARTH_RADIUS_M * Math.PI) / 180;
const RADIANS = Math.PI / 180;
/** A summer morning, 2026-07-04 06:30:00 UTC, in seconds since the epoch. */
const START_TIME_S = Date.UTC(2026, 6, 4, 6, 30, 0) / 1000;

/**
 * The example trip of the TESTS (`jotunheimen`): the tile fixtures are cut around it. The example a visitor opens on
 * `/rediger-kart` is another file, `public/examples/trollstien.gpx`, which nothing here makes.
 *
 * Where it starts: on the shore at the east end of Gjende, in Jotunheimen, chosen from
 * general knowledge of the area and moved until no point of the walk is on the water (the terrain model
 * gives a lake one flat height, which made a trip that began on the lake look like a stretch of
 * dead-level ground; `tests/fixtures.test.mjs` pins that every point is above the lake). The path from
 * there is a random walk, so it is invented: it does not follow a real trail. Its heights are not
 * invented: they are read from the terrain fixture (`terrain.mjs`), so the trip sits on the ground
 * the map shows.
 */
const EXAMPLE_START = { lat: 61.4993, lon: 8.7829 };

const EXAMPLE_PATH = 'tests/fixtures/gpx/jotunheimen.gpx';
/** The heights sampled from the terrain fixture, one per point of the example trip: `node tests/fixtures/terrain.mjs` writes it. */
const EXAMPLE_TERRAIN_PATH = 'tests/fixtures/example-terrain.json';
const BIG_PATH = 'tests/fixtures/generated/big.gpx';
const BIG_SPIKED_PATH = 'tests/fixtures/generated/big-spiked.gpx';
const OVER_LIMIT_PATH = 'tests/fixtures/generated/over-limit.gpx';
/** The viewer opens a file above this many points with a warning (`WARNING_POINT_COUNT` in resources/js/gpx/problems.ts), so `over-limit` has one more. */
const WARNING_POINT_COUNT = 100_000;

// ---------------------------------------------------------------------------------------------
// Random numbers
// ---------------------------------------------------------------------------------------------

/** FNV-1a: a 32-bit hash of a string, to give each fixture its own seed. */
function hashString(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
    }
    return hash >>> 0;
}

/** A seeded pseudo-random source (mulberry32), small enough to read and identical on every machine. */
class Rng {
    constructor(seed) {
        this.state = seed >>> 0;
    }

    /** A uniform number in [0, 1). */
    next() {
        this.state = (this.state + 0x6d2b79f5) >>> 0;
        let t = this.state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    /** Roughly normal, mean 0, deviation 1: four uniforms added (Irwin-Hall), with no `log` or `cos`. */
    normal() {
        return (this.next() + this.next() + this.next() + this.next() - 2) * Math.sqrt(3);
    }

    /** One value from `[[value, weight], ...]`. */
    pick(table) {
        const total = table.reduce((sum, [, weight]) => sum + weight, 0);
        let roll = this.next() * total;
        for (const [value, weight] of table) {
            roll -= weight;
            if (roll < 0) return value;
        }
        return table.at(-1)[0];
    }
}

/** The PRNG for one fixture. */
const rngFor = (name) => new Rng(hashString(`${SEED}:${name}`));

/** A slowly wandering value: each call keeps `keep` of the last one and adds a little noise. */
function wander(rng, keep, scale) {
    let value = 0;
    return () => {
        value = keep * value + scale * rng.normal();
        return value;
    };
}

// ---------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------

const round = (value, decimals) => Number(value.toFixed(decimals));
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
// Smallest and largest of a list by a loop: `Math.min(...list)` passes every item as an argument and
// throws a RangeError somewhere above 100,000 of them, which a long track would reach.
const lowest = (values) => values.reduce((low, value) => (value < low ? value : low), Infinity);
const highest = (values) => values.reduce((high, value) => (value > high ? value : high), -Infinity);

/** The point `northM` and `eastM` metres from `origin`, on a flat patch of the sphere. */
function offset(origin, northM, eastM) {
    return {
        lat: origin.lat + northM / METRES_PER_DEGREE_LAT,
        lon: origin.lon + eastM / (METRES_PER_DEGREE_LAT * Math.cos(origin.lat * RADIANS)),
    };
}

/**
 * A track point, rounded to what the file will say, so every number computed later (distances,
 * speeds) is about the bytes and not about the doubles that made them. `ele` is metres, `time`
 * whole seconds since the epoch; either may be left out.
 */
function makePoint({ lat, lon }, ele, time) {
    const point = { lat: round(lat, 6), lon: round(lon, 6) };
    if (ele !== undefined) point.ele = round(ele, 1);
    if (time !== undefined) point.time = time;
    return point;
}

/** Great-circle metres between two points. */
function haversineM(a, b) {
    const sinLat = Math.sin(((b.lat - a.lat) * RADIANS) / 2);
    const sinLon = Math.sin(((b.lon - a.lon) * RADIANS) / 2);
    const h = sinLat * sinLat + Math.cos(a.lat * RADIANS) * Math.cos(b.lat * RADIANS) * sinLon * sinLon;
    return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

const length = (points) => points.slice(1).reduce((sum, point, i) => sum + haversineM(points[i], point), 0);

/**
 * A walk of `count` points from `start`. At each step `heading(frac)` is the bearing in degrees
 * (0 north, 90 east), `speed(frac)` metres per second and `dt(i)` the seconds since the last point;
 * `frac` runs from 0 to 1 over the walk. `jitterM` is GPS noise added to every position without
 * moving the walker. Heights come from `ele(frac)`.
 */
function walk(
    rng,
    { start, count, heading, ele, speed = () => 1.3, dt = () => 2, jitterM = 0, startTime = START_TIME_S },
) {
    const points = [];
    let north = 0;
    let east = 0;
    let time = startTime;
    for (let i = 0; i < count; i++) {
        const frac = i / (count - 1);
        if (i > 0) {
            const seconds = dt(i);
            const step = speed(frac) * seconds;
            const bearing = heading(frac) * RADIANS;
            north += step * Math.cos(bearing);
            east += step * Math.sin(bearing);
            time += seconds;
        }
        const noise = jitterM ? [jitterM * rng.normal(), jitterM * rng.normal()] : [0, 0];
        points.push(makePoint(offset(start, north + noise[0], east + noise[1]), ele(frac), time));
    }
    return points;
}

/** A copy of `points` without the property `key` (`ele` or `time`). */
function without(points, key) {
    return points.map((point) => {
        const copy = { ...point };
        delete copy[key];
        return copy;
    });
}

// ---------------------------------------------------------------------------------------------
// Facts: what a test may rely on
// ---------------------------------------------------------------------------------------------

const iso = (seconds) => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
const tenth = (value) => Math.round(value * 10) / 10;

/** The facts every track file carries, from its segments as written; `extra` adds the file's own. */
function trackFacts(segments, extra = {}) {
    const points = segments.flat();
    const heights = points.every((p) => p.ele !== undefined);
    const times = points.every((p) => p.time !== undefined);
    const distance = tenth(segments.reduce((sum, segment) => sum + length(segment), 0));
    const facts = {
        kind: 'track',
        pointCount: points.length,
        segmentCount: segments.length,
        hasHeights: heights,
        hasTimes: times,
        distanceM: distance,
        distanceToleranceM: Math.max(1, Math.ceil(distance * 0.001)),
    };
    if (heights) {
        facts.minEleM = lowest(points.map((p) => p.ele));
        facts.maxEleM = highest(points.map((p) => p.ele));
    }
    if (times) {
        facts.startTime = iso(points[0].time);
        facts.endTime = iso(points.at(-1).time);
        facts.durationS = points.at(-1).time - points[0].time;
    }
    return { ...facts, ...extra };
}

/** Climbing and descending, summed over the raw height differences (no smoothing). */
function climb(points) {
    let ascent = 0;
    let descent = 0;
    for (let i = 1; i < points.length; i++) {
        const change = points[i].ele - points[i - 1].ele;
        if (change > 0) ascent += change;
        else descent -= change;
    }
    return { ascentM: tenth(ascent), descentM: tenth(descent) };
}

// ---------------------------------------------------------------------------------------------
// GPX text
// ---------------------------------------------------------------------------------------------

const GPX_NAMESPACE = 'http://www.topografix.com/GPX/1/1';

const escapeXml = (text) =>
    text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** One `<trkpt>`, `<rtept>` or `<wpt>`: GPX wants the children in this order. */
function pointXml(tag, point, extension) {
    let inner = '';
    if (point.ele !== undefined) inner += `<ele>${point.ele.toFixed(1)}</ele>`;
    if (point.time !== undefined) inner += `<time>${iso(point.time)}</time>`;
    if (point.name !== undefined) inner += `<name>${escapeXml(point.name)}</name>`;
    if (point.desc !== undefined) inner += `<desc>${escapeXml(point.desc)}</desc>`;
    if (point.sym !== undefined) inner += `<sym>${escapeXml(point.sym)}</sym>`;
    if (point.sensors && extension) {
        // Garmin's schema fixes the order: air temperature, heart rate, cadence. A sensor that
        // dropped out is simply absent, as on a real watch.
        const { prefix } = extension;
        const { atemp, hr, cad } = point.sensors;
        let values = `<${prefix}:atemp>${atemp.toFixed(1)}</${prefix}:atemp>`;
        if (hr !== undefined) values += `<${prefix}:hr>${hr}</${prefix}:hr>`;
        values += `<${prefix}:cad>${cad}</${prefix}:cad>`;
        inner += `<extensions><${prefix}:TrackPointExtension>${values}</${prefix}:TrackPointExtension></extensions>`;
    }
    return `<${tag} lat="${point.lat.toFixed(6)}" lon="${point.lon.toFixed(6)}">${inner}</${tag}>`;
}

/**
 * A whole GPX 1.1 document with a `<metadata>` name, waypoints, an optional route and the
 * track segments, in the order the schema requires. Points are one per line so a diff stays
 * readable, with no indentation to keep the example trip small.
 */
function gpxDocument({ name, segments = [], route, waypoints = [], extension }) {
    const namespaces = extension ? ` xmlns:${extension.prefix}="${extension.namespace}"` : '';
    const lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<gpx version="1.1" creator="TurLink synthetic fixtures" xmlns="${GPX_NAMESPACE}"${namespaces}>`,
        `<metadata><name>${escapeXml(name)}</name></metadata>`,
        ...waypoints.map((point) => pointXml('wpt', point)),
    ];
    if (route) {
        lines.push('<rte>', `<name>${escapeXml(name)}</name>`);
        lines.push(...route.map((point) => pointXml('rtept', point)), '</rte>');
    }
    if (segments.length > 0) {
        lines.push('<trk>', `<name>${escapeXml(name)}</name>`);
        for (const segment of segments) {
            lines.push('<trkseg>', ...segment.map((point) => pointXml('trkpt', point, extension)), '</trkseg>');
        }
        lines.push('</trk>');
    }
    lines.push('</gpx>');
    return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------
// The fixtures
// ---------------------------------------------------------------------------------------------

/** Seconds between the example trip's points, as a phone that records every few seconds would give. */
const PHONE_INTERVALS = [
    [2, 25],
    [3, 50],
    [4, 15],
    [5, 7],
    [10, 3],
];

/** Heights along the example trip, as `[fraction of the walk, metres]`: up to a ridge and down. */
const EXAMPLE_PROFILE = [
    [0, 985],
    [0.12, 1040],
    [0.4, 1480],
    [0.58, 1650],
    [0.68, 1610],
    [1, 1020],
];

/** Height at `frac` of the walk: cosine-eased between the profile's control points. */
function profileHeight(frac) {
    const next = EXAMPLE_PROFILE.findIndex(([at]) => at >= frac);
    const [from, to] = [EXAMPLE_PROFILE[Math.max(next - 1, 0)], EXAMPLE_PROFILE[Math.max(next, 1)]];
    const t = clamp((frac - from[0]) / (to[0] - from[0]), 0, 1);
    return from[1] + (to[1] - from[1]) * ((1 - Math.cos(Math.PI * t)) / 2);
}

/**
 * Stand still: `seconds` of points a few metres around point `at`, one every `dtS`, then the walk
 * carries on with its later times pushed back by `seconds`.
 */
function insertPause(rng, points, at, seconds, dtS) {
    const anchor = points[at];
    const pause = [];
    for (let k = 1; k <= seconds / dtS; k++) {
        const here = offset(anchor, rng.normal(), rng.normal());
        pause.push(makePoint(here, anchor.ele + 0.3 * rng.normal(), anchor.time + k * dtS));
    }
    const later = points.slice(at + 1).map((point) => ({ ...point, time: point.time + seconds }));
    return [...points.slice(0, at + 1), ...pause, ...later];
}

/** Where the example trip pauses (index of the point, seconds, seconds between its points) and where its one GPS spike is. */
const EXAMPLE_PAUSE_AT = 1700;
const EXAMPLE_PAUSE_SECONDS = 360;
const EXAMPLE_PAUSE_INTERVAL_S = 3;
const EXAMPLE_SPIKE_INDEX = 1100;

/**
 * The example trip's points: a walk of about 13 km from a start above Gjende, a few thousand points
 * with times, one GPS spike and one six-minute pause. The heights here are an invented smooth profile
 * and are replaced by `exampleTrip`; the POSITIONS and times are final, which is what
 * `terrain.mjs` samples the real heights at. (The random draws that made the invented heights are
 * still made, so changing how heights are given never moves a point.) With `spiked: false` the spike's
 * point stays where the walker was, which is where its height is read: a lone GPS fix in the wrong place
 * does not change the ground the walker is on.
 */
export function exampleTripPoints({ spiked = true } = {}) {
    const rng = rngFor('jotunheimen');
    const turn = wander(rng, 0.97, 1.5);
    const bump = wander(rng, 0.9, 0.25);
    const walked = walk(rng, {
        start: EXAMPLE_START,
        count: 2700,
        heading: (frac) =>
            285 + 55 * Math.sin(2 * Math.PI * 1.3 * frac + 0.5) + 25 * Math.sin(2 * Math.PI * 3.7 * frac) + turn(),
        ele: (frac) => profileHeight(frac) + bump(),
        speed: () => clamp(1.1 + 0.1 * rng.normal(), 0.6, 1.6),
        dt: () => rng.pick(PHONE_INTERVALS),
        jitterM: 0.5,
    });

    const points = insertPause(rng, walked, EXAMPLE_PAUSE_AT, EXAMPLE_PAUSE_SECONDS, EXAMPLE_PAUSE_INTERVAL_S);

    // One lone point 1.5 km north-east of where the walker was: both legs to it are impossibly fast.
    if (!spiked) return points;
    const real = points[EXAMPLE_SPIKE_INDEX];
    points[EXAMPLE_SPIKE_INDEX] = makePoint(
        offset(real, 1500 * Math.cos(40 * RADIANS), 1500 * Math.sin(40 * RADIANS)),
        real.ele,
        real.time,
    );
    return points;
}

/** The heights read from the terrain fixture; throws, saying what to run, when they do not fit the path. */
function exampleTerrainHeights(pointCount) {
    let table;
    try {
        table = JSON.parse(readFileSync(join(ROOT, EXAMPLE_TERRAIN_PATH), 'utf8'));
    } catch (error) {
        throw new Error(`${EXAMPLE_TERRAIN_PATH} is missing or not JSON: run "node tests/fixtures/terrain.mjs"`, {
            cause: error,
        });
    }
    if (table.heights.length !== pointCount) {
        throw new Error(
            `${EXAMPLE_TERRAIN_PATH} has ${table.heights.length} heights for ${pointCount} points: run "node tests/fixtures/terrain.mjs"`,
        );
    }
    return table.heights;
}

/**
 * The example trip: `exampleTripPoints` with the height of the terrain under each point. It covers
 * about 13 km, starts on the shore of Gjende (every point is above the lake), climbs to a ridge
 * and comes down again.
 */
function exampleTrip() {
    const walked = exampleTripPoints();
    const heights = exampleTerrainHeights(walked.length); // read at the walker's places: the spike keeps the ground's height
    const points = walked.map((point, i) => ({ ...point, ele: heights[i] }));

    const spikeIndex = EXAMPLE_SPIKE_INDEX;
    const pauseAt = EXAMPLE_PAUSE_AT;
    const pauseSeconds = EXAMPLE_PAUSE_SECONDS;
    const pauseIntervalS = EXAMPLE_PAUSE_INTERVAL_S;
    const spikeSeconds = points[spikeIndex].time - points[spikeIndex - 1].time;

    const pauseEnd = pauseAt + pauseSeconds / pauseIntervalS;
    const radius = highest(points.slice(pauseAt, pauseEnd + 1).map((p) => haversineM(points[pauseAt], p)));
    const withoutSpike = points.filter((_, i) => i !== spikeIndex);
    return {
        content: gpxDocument({ name: 'Example trip, Jotunheimen', segments: [points] }),
        facts: trackFacts([points], {
            spike: {
                index: spikeIndex,
                offsetM: 1500,
                impliedSpeedMS: tenth(haversineM(points[spikeIndex - 1], points[spikeIndex]) / spikeSeconds),
            },
            distanceWithoutSpikeM: tenth(length(withoutSpike)),
            pause: {
                startIndex: pauseAt,
                endIndex: pauseEnd,
                startTime: iso(points[pauseAt].time),
                endTime: iso(points[pauseEnd].time),
                durationS: points[pauseEnd].time - points[pauseAt].time,
                radiusM: Math.ceil(radius * 10) / 10,
            },
            heightsFrom: 'terrain fixture (tests/fixtures/example-terrain.json)',
        }),
    };
}

/** A walk of `count` points with heights and a time every `dtS` seconds, for the plainer fixtures. */
function plainWalk(rng, { start, count, dtS, bearing = 70, speed = 1.3 }) {
    const turn = wander(rng, 0.95, 1);
    return walk(rng, {
        start,
        count,
        heading: (frac) => bearing + 30 * Math.sin(2 * Math.PI * frac) + turn(),
        ele: (frac) => 1100 + 150 * Math.sin(Math.PI * frac),
        speed: () => speed,
        dt: () => dtS,
        jitterM: 0.5,
    });
}

/** 0.1 degrees of latitude along one meridian with a climb whose ascent and descent are exact. */
function meridianLine() {
    const points = [];
    for (let i = 0; i <= 100; i++) {
        // +10 m a point for 40 points, -7.5 for 20, +6 for 40: ascent 640 m, descent 150 m.
        const ele = i <= 40 ? 100 + 10 * i : i <= 60 ? 500 - 7.5 * (i - 40) : 350 + 6 * (i - 60);
        points.push(makePoint({ lat: 61 + i * 0.001, lon: 8.8 }, ele, START_TIME_S + i * 80));
    }
    return {
        content: gpxDocument({ name: 'Meridian line', segments: [points] }),
        // The one fixture whose distance is known in closed form, so its tolerance is tight.
        facts: trackFacts([points], { ...climb(points), distanceToleranceM: 1 }),
    };
}

/** A closed loop around a lake-shaped curve, last point equal to the first. */
function loop() {
    const centre = { lat: 61.3722, lon: 8.4795 };
    const count = 400;
    const points = [];
    for (let i = 0; i < count; i++) {
        const angle = (2 * Math.PI * i) / count;
        const radius = 800 * (1 + 0.2 * Math.sin(3 * angle) + 0.1 * Math.cos(2 * angle));
        const ele = 1100 + 40 * Math.sin(2 * angle);
        points.push(
            makePoint(offset(centre, radius * Math.cos(angle), radius * Math.sin(angle)), ele, START_TIME_S + i * 9),
        );
    }
    points.push({ ...points[0], time: START_TIME_S + count * 9 });
    return {
        content: gpxDocument({ name: 'Loop', segments: [points] }),
        facts: trackFacts([points], { closed: true }),
    };
}

/** Out along a curve and back along exactly the same points, time running on. */
function outAndBack() {
    const rng = rngFor('out-and-back');
    const out = plainWalk(rng, { start: { lat: 61.5412, lon: 8.3317 }, count: 150, dtS: 10, bearing: 120 });
    const back = out
        .slice(0, -1)
        .reverse()
        .map((point, i) => ({ ...point, time: out.at(-1).time + (i + 1) * 10 }));
    const points = [...out, ...back];
    return {
        content: gpxDocument({ name: 'Out and back', segments: [points] }),
        facts: trackFacts([points], { turnIndex: out.length - 1 }),
    };
}

/** Two `<trkseg>`s with a long jump and forty minutes (2400 s) between them. */
function twoSegments() {
    const rng = rngFor('two-segments');
    const first = plainWalk(rng, { start: { lat: 61.4417, lon: 8.5532 }, count: 150, dtS: 5, bearing: 90 });
    const gapStart = first.at(-1);
    const secondStart = makePoint(offset(gapStart, 1500, 2000), 1200, gapStart.time + 2400);
    const second = plainWalk(rng, { start: secondStart, count: 150, dtS: 5, bearing: 200 }).map((point) => ({
        ...point,
        time: point.time - START_TIME_S + secondStart.time,
    }));
    const segments = [first, second];
    return {
        content: gpxDocument({ name: 'Two segments', segments }),
        facts: trackFacts(segments, {
            segments: segments.map((segment) => ({ pointCount: segment.length, distanceM: tenth(length(segment)) })),
            gapM: tenth(haversineM(first.at(-1), second[0])),
            gapS: second[0].time - first.at(-1).time,
        }),
    };
}

/**
 * A short walk in the Sierra de Guadarrama, north-west of Madrid: outside Norway, where TurLink's map
 * has only the world at low detail. The path is a random walk like the others (invented), and the
 * only place name is the deliberate one.
 */
function spain() {
    const rng = rngFor('spain');
    const start = { lat: 40.8517, lon: -3.9545 };
    const points = plainWalk(rng, { start, count: 240, dtS: 8, bearing: 60 });
    return {
        content: gpxDocument({ name: 'Sierra de Guadarrama', segments: [points] }),
        facts: trackFacts([points], { outsideNorway: true, country: 'ES' }),
    };
}

/** A track with times only, and one with heights only: the other half of each is missing. */
function bareWalk(name, drop) {
    const points = without(plainWalk(rngFor(name), { start: { lat: 61.6047, lon: 8.2619 }, count: 200, dtS: 5 }), drop);
    return {
        content: gpxDocument({ name, segments: [points] }),
        facts: trackFacts([points]),
    };
}

/**
 * A walk with planted GPS spikes: each is `count` points, from `index` on, that the receiver put `offsetM` metres
 * away on `bearing` (the whole run shifted by the same amount, as a bad fix is) while the walker went on along
 * the path. Their heights, and with times their times, stay the walker's. With `timed: false` the file has no
 * `<time>`, so a reader can only judge by geometry. The facts say where each spike is and what the distance is
 * without them, which is what removing them must give.
 */
function spikedWalk(name, { timed, spikes }) {
    const rng = rngFor(name);
    const walked = plainWalk(rng, { start: { lat: 61.5906, lon: 8.1624 }, count: 400, dtS: 4, bearing: 100 });
    const planted = walked.map((point) => ({ ...point }));
    for (const { index, count, offsetM, bearing } of spikes) {
        for (let i = index; i < index + count; i++) {
            const moved = offset(
                walked[i],
                offsetM * Math.cos(bearing * RADIANS),
                offsetM * Math.sin(bearing * RADIANS),
            );
            planted[i] = makePoint(moved, walked[i].ele, walked[i].time);
        }
    }
    const points = timed ? planted : without(planted, 'time');
    const spiked = new Set(spikes.flatMap(({ index, count }) => Array.from({ length: count }, (_, k) => index + k)));
    return {
        content: gpxDocument({ name, segments: [points] }),
        facts: trackFacts([points], {
            spikes: spikes.map(({ index, count, offsetM }) => ({ index, count, offsetM })),
            distanceWithoutSpikesM: tenth(length(points.filter((_, i) => !spiked.has(i)))),
        }),
    };
}

/** A planned route: `<rte>` and `<rtept>`s with heights, and no `<trk>` at all. */
function routeOnly() {
    const rng = rngFor('route-only');
    const points = without(
        plainWalk(rng, { start: { lat: 61.3159, lon: 8.6741 }, count: 25, dtS: 400, bearing: 40 }),
        'time',
    );
    const route = points.map((point, i) => ({ ...point, name: i === 0 ? 'Start' : i === 24 ? 'Finish' : undefined }));
    return {
        content: gpxDocument({ name: 'Route only', route }),
        facts: {
            kind: 'route',
            pointCount: route.length,
            segmentCount: 0,
            hasHeights: true,
            hasTimes: false,
            distanceM: tenth(length(route)),
            distanceToleranceM: Math.max(1, Math.ceil(length(route) * 0.001)),
            minEleM: lowest(route.map((p) => p.ele)),
            maxEleM: highest(route.map((p) => p.ele)),
        },
    };
}

/** A short track and five waypoints, including names that need XML escaping and non-ASCII text. */
function waypointsFile() {
    const rng = rngFor('waypoints');
    const track = plainWalk(rng, { start: { lat: 61.4783, lon: 8.8221 }, count: 100, dtS: 5 });
    // The summit is the track's own highest point, at its position and height, so a test can check
    // "the waypoint named Topp is where the elevation graph peaks". The rest sit a few metres off the track.
    const top = track.findIndex((point) => point.ele === highest(track.map((p) => p.ele)));
    const named = [
        [10, 'Hytta', 'Start of the walk', 'Lodge'],
        [35, 'Rast & mat', 'Lunch stop', 'Picnic Area'],
        [55, 'Utsikt \u2013 \u00c5sen', 'The view', 'Scenic Area'],
        [75, 'Bru <ny>', 'Footbridge', 'Bridge'],
        [top, 'Topp', 'Highest point', 'Summit'],
    ];
    const waypoints = named.map(([at, name, desc, sym], i) => ({
        ...(at === top
            ? { lat: track[at].lat, lon: track[at].lon, ele: track[at].ele }
            : makePoint(offset(track[at], 12 + i, -9 - i), track[at].ele, undefined)),
        name,
        desc,
        sym,
    }));
    return {
        content: gpxDocument({ name: 'Waypoints', waypoints, segments: [track] }),
        facts: trackFacts([track], {
            waypoints: waypoints.map(({ name, lat, lon, ele }) => ({ name, lat, lon, eleM: ele })),
        }),
    };
}

/** Only `<wpt>`s: no track and no route, so there is no line to draw, only places. */
function waypointsOnly() {
    const rng = rngFor('waypoints-only');
    const walk = plainWalk(rng, { start: { lat: 61.4501, lon: 8.7012 }, count: 4, dtS: 60, bearing: 30 });
    const named = [
        ['Hytta', 'Lodge'],
        ['Rast & mat', 'Picnic Area'],
        ['Utsikt \u2013 \u00c5sen', 'Scenic Area'],
    ];
    const waypoints = [
        ...named.map(([name, sym], i) => ({ ...makePoint(walk[i], walk[i].ele, undefined), name, sym })),
        // One with nothing but a position: the page must give it a name of its own.
        makePoint(walk[3], undefined, undefined),
    ];
    return {
        content: gpxDocument({ name: 'Waypoints only', waypoints }),
        facts: {
            kind: 'waypoints',
            pointCount: 0,
            segmentCount: 0,
            waypoints: waypoints.map(({ name, lat, lon, ele }) => ({
                name: name ?? null,
                lat,
                lon,
                eleM: ele ?? null,
            })),
        },
    };
}

/** A track where only ONE point has a `<time>`: a duration cannot be known (kart3d said zero). */
function oneTimedPoint() {
    const track = plainWalk(rngFor('one-timed-point'), { start: { lat: 61.5712, lon: 8.5231 }, count: 60, dtS: 5 });
    const points = track.map((point, i) => (i === 10 ? point : without([point], 'time')[0]));
    return {
        content: gpxDocument({ name: 'One timed point', segments: [points] }),
        facts: trackFacts([points], { timedPoints: 1 }),
    };
}

/**
 * The bytes windows-1252 gives to the characters that are not also Latin-1 (the 0x80-0x9F block). Node
 * has a `latin1` encoding but no `windows-1252`, so the fixture writer carries the few it needs.
 */
const WINDOWS_1252_BYTES = new Map([
    ['\u20ac', 0x80],
    ['\u2018', 0x91],
    ['\u2019', 0x92],
    ['\u201c', 0x93],
    ['\u201d', 0x94],
    ['\u2013', 0x96],
    ['\u2014', 0x97],
]);

/** The text as bytes in `encoding`; a character the encoding has no byte for is a bug in the fixture, so it throws. */
function encodeAs(encoding, text) {
    if (encoding === 'utf-16') return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    return Buffer.from(
        Array.from(text, (character) => {
            const code = WINDOWS_1252_BYTES.get(character) ?? character.codePointAt(0);
            if (code > 0xff) throw new Error(`U+${code.toString(16)} has no byte in ${encoding}`);
            if (encoding === 'latin1' && WINDOWS_1252_BYTES.has(character))
                throw new Error(`${character} is not Latin-1`);
            return code;
        }),
    );
}

/**
 * A short track with a trip name and two waypoint names that need more than ASCII, written in an older
 * encoding with an XML declaration that says so. The core must read the letters (Latin-1, windows-1252) or
 * name the encoding it refuses (UTF-16). The text of the names is in `facts`, as UTF-8 characters.
 */
function encodedFile(name, { encoding, label, tripName, waypointNames }) {
    const track = plainWalk(rngFor(name), { start: { lat: 61.3314, lon: 8.9273 }, count: 40, dtS: 10 });
    const waypoints = waypointNames.map((waypointName, i) => ({
        ...makePoint(offset(track[i * 10], 8, 6), track[i * 10].ele, undefined),
        name: waypointName,
    }));
    const text = gpxDocument({ name: tripName, waypoints, segments: [track] }).replace(
        'encoding="UTF-8"',
        `encoding="${label}"`,
    );
    return {
        content: encodeAs(encoding, text),
        facts: trackFacts([track], { encoding: label, tripName, waypointNames }),
    };
}

/** Heart rate, cadence and air temperature in a Garmin TrackPointExtension, with a gap in the heart rate. */
function sensorsFile(name, extension) {
    const rng = rngFor(name);
    const track = plainWalk(rng, { start: { lat: 61.5246, lon: 8.6128 }, count: 200, dtS: 3 });
    const hrMissingIndices = [60, 61, 62, 63, 64];
    const points = track.map((point, i) => {
        const sensors = {
            atemp: round(9 + 2 * Math.sin(i / 60) + 0.1 * rng.normal(), 1),
            cad: clamp(Math.round(80 + 6 * Math.sin(i / 17) + 2 * rng.normal()), 60, 100),
        };
        if (!hrMissingIndices.includes(i))
            sensors.hr = clamp(Math.round(110 + 35 * Math.sin(i / 30) + 3 * rng.normal()), 90, 175);
        return { ...point, sensors };
    });
    const all = (key) => points.flatMap((p) => (p.sensors[key] === undefined ? [] : [p.sensors[key]]));
    return {
        content: gpxDocument({ name, segments: [points], extension }),
        facts: trackFacts([points], {
            hrMinBpm: lowest(all('hr')),
            hrMaxBpm: highest(all('hr')),
            hrMissingIndices,
            cadMax: highest(all('cad')),
            atempMinC: lowest(all('atemp')),
            atempMaxC: highest(all('atemp')),
        }),
    };
}

/**
 * `count` points a second apart on a long wandering track: generated on demand, never committed. With `spikes`, that
 * many GPS spikes are planted (of one to three points, 600 m off, 4,500 points apart from point 2,000 on): the worst
 * case for the suggestions the core measures after every edit, which the browser test times.
 */
function bigTrack(name, count, spikes = 0) {
    const rng = rngFor(name);
    const turn = wander(rng, 0.999, 0.5);
    const points = walk(rng, {
        start: { lat: 61.2, lon: 8.2 },
        count,
        heading: (frac) => 90 + 120 * Math.sin(2 * Math.PI * 7 * frac) + turn(),
        ele: (frac) => 800 + 600 * Math.sin(2 * Math.PI * 3 * frac) + 100 * Math.sin(2 * Math.PI * 17 * frac),
        speed: () => 1.4,
        dt: () => 1,
        jitterM: 0.5,
    });
    const planted = [];
    for (let k = 0; k < spikes; k++) {
        const index = 2000 + k * 4500;
        const run = 1 + (k % 3);
        const bearing = (40 + 37 * k) * RADIANS;
        for (let i = index; i < index + run; i++) {
            const moved = offset(points[i], 600 * Math.cos(bearing), 600 * Math.sin(bearing));
            points[i] = makePoint(moved, points[i].ele, points[i].time);
        }
        planted.push({ index, count: run, offsetM: 600 });
    }
    const titles = { big: 'Big track', 'big-spiked': 'Big track with spikes' };
    return {
        content: gpxDocument({ name: titles[name] ?? 'Over the limit', segments: [points] }),
        facts: trackFacts([points], spikes ? { spikes: planted } : {}),
    };
}

const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';
const GPX_OPEN = `<gpx version="1.1" creator="TurLink synthetic fixtures" xmlns="${GPX_NAMESPACE}">`;
const TWO_POINTS = [
    '<trk><trkseg>',
    '<trkpt lat="61.500000" lon="8.800000"><ele>1000.0</ele><time>2026-07-04T06:30:00Z</time></trkpt>',
    '<trkpt lat="61.500100" lon="8.800100"><ele>1001.0</ele><time>2026-07-04T06:30:02Z</time></trkpt>',
    '</trkseg></trk>',
];

/** Two points, then a `<trkpt>` that is never closed: the parser must say where it broke. */
const MALFORMED = [
    XML_DECLARATION,
    GPX_OPEN,
    ...TWO_POINTS.slice(0, 3),
    '<trkpt lat="61.500200" lon="8.800200"><ele>1002.0</ele>',
    '</trkseg></trk></gpx>',
    '',
].join('\n');

/**
 * A document type declaration with entities, one of them external. A parser must refuse the file
 * rather than expand it (the XXE class of attack). The external entity names a file that does
 * not exist, so nothing real is read even by a parser that gets it wrong.
 */
const DOCTYPE = [
    XML_DECLARATION,
    '<!DOCTYPE gpx [',
    '<!ENTITY greeting "synthetic">',
    '<!ENTITY dummy SYSTEM "file:///turlink-fixture-does-not-exist">',
    ']>',
    GPX_OPEN,
    '<metadata><name>&dummy;</name></metadata>',
    ...TWO_POINTS,
    '</gpx>',
    '',
].join('\n');

/**
 * A DOCTYPE that declares nothing: no entity, no external file. kart3d let such a file through; the
 * core refuses every DOCTYPE, so that the rule needs no judgement about what a declaration does.
 */
const HARMLESS_DOCTYPE = [XML_DECLARATION, '<!DOCTYPE gpx>', GPX_OPEN, ...TWO_POINTS, '</gpx>', ''].join('\n');

/** Well-formed XML that is not GPX: a viewer must say so, and not "malformed". */
const NOT_GPX = [
    XML_DECLARATION,
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">',
    '<title>Not a track</title>',
    '<circle cx="5" cy="5" r="4"/>',
    '</svg>',
    '',
].join('\n');

/** GPX whose third point has a latitude that is not a number. */
const INVALID_COORDINATE = [
    XML_DECLARATION,
    GPX_OPEN,
    ...TWO_POINTS.slice(0, 3),
    '<trkpt lat="north" lon="8.800200"><ele>1002.0</ele><time>2026-07-04T06:30:04Z</time></trkpt>',
    '</trkseg></trk></gpx>',
    '',
].join('\n');

/** A track that is there and has no points: a `<trk>` with an empty `<trkseg>`. */
const NO_POINTS = [
    XML_DECLARATION,
    GPX_OPEN,
    '<metadata><name>No points</name></metadata>',
    '<trk><name>No points</name><trkseg></trkseg></trk>',
    '</gpx>',
    '',
].join('\n');

/**
 * Every fixture: its name, what it is for, how a parser should treat it (`expect`), and where it
 * lives. `committed: false` files are written only on request.
 */
const DEFINITIONS = [
    {
        name: 'jotunheimen',
        path: EXAMPLE_PATH,
        purpose:
            'The example trip of the tests: about 13 km from the shore of Gjende (invented path) with heights read from the terrain fixture, times, one GPS spike and one six-minute pause.',
        make: exampleTrip,
    },
    {
        name: 'meridian-line',
        purpose:
            'A straight line along a meridian with a climb of known ascent and descent: the known answer for distance, ascent and descent.',
        make: meridianLine,
    },
    {
        name: 'loop',
        purpose: 'A closed loop whose last point repeats the first: distance, and a graph that returns to its start.',
        make: loop,
    },
    {
        name: 'out-and-back',
        purpose:
            'Out along a path and back over the same points with time running on: map overlap, the cursor link, the turning point.',
        make: outAndBack,
    },
    {
        name: 'two-segments',
        purpose:
            'Two track segments with a kilometres-long jump and a gap in time between them: nothing may be computed across the gap.',
        make: twoSegments,
    },
    {
        name: 'spain',
        purpose:
            'A short walk in the Sierra de Guadarrama, Spain (invented path): outside Norway, where the map has little detail and the page says so.',
        make: spain,
    },
    {
        name: 'no-heights',
        purpose: 'A track with times and no <ele> at all: a height that cannot be known is absent, never zero.',
        make: () => bareWalk('no-heights', 'ele'),
    },
    {
        name: 'no-times',
        purpose: 'A track with heights and no <time> at all: no duration, no speed, spike detection by geometry only.',
        make: () => bareWalk('no-times', 'time'),
    },
    {
        name: 'spikes-timed',
        purpose:
            'A walk with times and three planted GPS spikes (one point 1.2 km off, two points 300 m off, four points 150 m off): each found by speed and removed to give the distance in the facts.',
        make: () =>
            spikedWalk('spikes-timed', {
                timed: true,
                spikes: [
                    { index: 100, count: 1, offsetM: 1200, bearing: 30 },
                    { index: 230, count: 2, offsetM: 300, bearing: 160 },
                    { index: 330, count: 4, offsetM: 150, bearing: 250 },
                ],
            }),
    },
    {
        name: 'spikes-no-times',
        purpose:
            'The same kind of walk with no <time> at all and two planted GPS spikes (one point 800 m off, three points 400 m off): found by geometry alone.',
        make: () =>
            spikedWalk('spikes-no-times', {
                timed: false,
                spikes: [
                    { index: 120, count: 1, offsetM: 800, bearing: 60 },
                    { index: 280, count: 3, offsetM: 400, bearing: 200 },
                ],
            }),
    },
    {
        name: 'route-only',
        purpose:
            'A planned route (<rte> with <rtept>s and heights) and no track: distance and heights but no times or speed.',
        make: routeOnly,
    },
    {
        name: 'waypoints',
        purpose: 'A short track and five <wpt>s, one name needing XML escaping and one with non-ASCII letters.',
        make: waypointsFile,
    },
    {
        name: 'waypoints-only',
        purpose:
            'Four <wpt>s and nothing else: no track, no route. The page lists them and marks them on the map; there is no line, no total and no graph.',
        make: waypointsOnly,
    },
    {
        name: 'latin1',
        purpose:
            'A track and two waypoints in ISO-8859-1 (the declaration says so; every \u00f8 is one byte): older Norwegian exports look like this. It must open with Bj\u00f8rnstad spelled right.',
        make: () =>
            encodedFile('latin1', {
                encoding: 'latin1',
                label: 'ISO-8859-1',
                tripName: 'Bj\u00f8rnstad rundt',
                waypointNames: ['Bj\u00f8rnstad gard', '\u00c6rfugl & \u00c5sen'],
            }),
    },
    {
        name: 'windows-1252',
        purpose:
            'The same kind of file in windows-1252, with the characters Latin-1 has no byte for: a curly quote, a dash and the euro sign (bytes 0x80-0x9F). It must open with them spelled right.',
        make: () =>
            encodedFile('windows-1252', {
                encoding: 'windows-1252',
                label: 'windows-1252',
                tripName: '\u00abKr\u00f8kla\u00bb \u2013 5 \u20ac turen',
                waypointNames: ['Rast \u201cved elva\u201d', 'Stein\u2019s plass'],
            }),
    },
    {
        name: 'utf-16',
        expect: 'encoding',
        purpose:
            'A GPX file in UTF-16 (byte order mark, two bytes a character): the core does not read it and must say which encoding is the problem, not that the file is damaged.',
        make: () =>
            encodedFile('utf-16', {
                encoding: 'utf-16',
                label: 'UTF-16',
                tripName: 'Bj\u00f8rnstad rundt',
                waypointNames: ['Bj\u00f8rnstad gard', 'Hytta'],
            }),
    },
    {
        name: 'one-timed-point',
        purpose:
            'A track where exactly one point has a <time>: a duration needs two, so it is unknown (kart3d said 0 s, which reads as "no time passed").',
        make: oneTimedPoint,
    },
    {
        name: 'sensors-v1',
        purpose:
            'Heart rate, cadence and air temperature in the Garmin TrackPointExtension v1 under the prefix ns3 (Garmin files often use ns3 for v1), heart rate missing for five points.',
        make: () =>
            sensorsFile('sensors-v1', {
                prefix: 'ns3',
                namespace: 'http://www.garmin.com/xmlschemas/TrackPointExtension/v1',
            }),
    },
    {
        name: 'sensors-v2',
        purpose:
            'The same kinds of sensor values in the v2 namespace under the prefix gpxtpx: with sensors-v1 it shows a parser must match the namespace, not the prefix, in both directions.',
        make: () =>
            sensorsFile('sensors-v2', {
                prefix: 'gpxtpx',
                namespace: 'http://www.garmin.com/xmlschemas/TrackPointExtension/v2',
            }),
    },
    {
        name: 'malformed',
        expect: 'malformed',
        purpose: 'XML that breaks halfway (a <trkpt> never closed): the parser must report an error, not guess.',
        make: () => ({ content: MALFORMED, facts: {} }),
    },
    {
        name: 'empty',
        expect: 'empty',
        purpose: 'A file of zero bytes.',
        make: () => ({ content: '', facts: {} }),
    },
    {
        name: 'doctype',
        expect: 'doctype',
        purpose:
            'A DOCTYPE with an external entity (XXE shape) pointing at a file that does not exist: the parser must refuse the file.',
        make: () => ({ content: DOCTYPE, facts: {} }),
    },
    {
        name: 'harmless-doctype',
        expect: 'doctype',
        purpose:
            'A bare <!DOCTYPE gpx> with no entity at all: kart3d accepted it, the core refuses every DOCTYPE, and the page says "unsupported" (recorded behaviour change).',
        make: () => ({ content: HARMLESS_DOCTYPE, facts: {} }),
    },
    {
        name: 'not-gpx',
        expect: 'not-gpx',
        purpose: 'Well-formed XML whose root element is <svg>: a viewer must say it is not a GPX file.',
        make: () => ({ content: NOT_GPX, facts: {} }),
    },
    {
        name: 'invalid-coordinate',
        expect: 'invalid-coordinate',
        purpose: 'GPX whose third <trkpt> has lat="north": the file is refused with a message about the coordinate.',
        make: () => ({ content: INVALID_COORDINATE, facts: {} }),
    },
    {
        name: 'no-points',
        expect: 'no-track',
        purpose:
            'GPX with a <trk> and an empty <trkseg>: well-formed and valid, and nothing to show. A viewer says so, and not "malformed".',
        make: () => ({ content: NO_POINTS, facts: {} }),
    },
    {
        name: 'big',
        path: BIG_PATH,
        committed: false,
        purpose:
            "A single track of 100,000 points one second apart (generated, git-ignored): load time, memory and frame rate under load. Exactly at the viewer's warning threshold, so it opens without a warning.",
        make: () => bigTrack('big', WARNING_POINT_COUNT),
    },
    {
        name: 'big-spiked',
        path: BIG_SPIKED_PATH,
        committed: false,
        purpose:
            'The same 100,000-point track with 20 planted GPS spikes (generated, git-ignored): the worst case for the suggestions that every answer of the core carries; the browser test times an edit, an undo and a turning-down on it.',
        make: () => bigTrack('big-spiked', WARNING_POINT_COUNT, 20),
    },
    {
        name: 'over-limit',
        path: OVER_LIMIT_PATH,
        committed: false,
        purpose:
            "The same kind of track with 100,001 points (generated, git-ignored): one over the viewer's warning threshold, so it opens with a warning.",
        make: () => bigTrack('over-limit', WARNING_POINT_COUNT + 1),
    },
];

/**
 * Builds every fixture in memory, in manifest order: `{ name, path, committed, purpose, expect,
 * content, bytes, sha256, facts }`. Pure: nothing is read or written.
 */
export function buildFixtures() {
    return DEFINITIONS.map(({ name, path, committed = true, expect = 'ok', purpose, make }) => {
        const { content, facts } = make();
        return {
            name,
            path: path ?? `tests/fixtures/gpx/${name}.gpx`,
            committed,
            purpose,
            expect,
            content,
            bytes: Buffer.byteLength(content),
            sha256: createHash('sha256').update(content).digest('hex'),
            facts,
        };
    });
}

/**
 * `manifest.json`: what tests load to learn what is true of each file. JSON has no comments, so
 * the `about` section documents the format.
 */
export function renderManifest(fixtures) {
    const manifest = {
        about: {
            seed: `Every file is derived from seed ${SEED} and its own name by tests/fixtures/generate.mjs; do not edit by hand, run "npm run fixtures".`,
            path: 'Relative to the repository root. Files with committed=false are made by "node tests/fixtures/generate.mjs --only <name>".',
            expect: 'ok: valid GPX to be read. empty, malformed, doctype, not-gpx, invalid-coordinate, no-track: a parser must refuse the file with an error (not-gpx: well-formed XML with another root element; invalid-coordinate: a <trkpt> whose lat is not a number; no-track: GPX with a <trk> that has no points). For doctype the refusal must come from the DOCTYPE itself, decided before any entity is resolved or loaded: a parser that only fails later, on an entity or on its own parse, does not count. This holds for EVERY DOCTYPE, an empty one included (harmless-doctype). Files with kind "route" carry no <trk> and files with kind "waypoints" carry neither <trk> nor <rte>: both are to be opened (a planned route is the line, with no times; waypoints are only places), and only a file with none of the three is "no-track".',
            facts: 'True of the file as written. Indexes count points from 0 across all segments, times are UTC.',
            distance:
                'Haversine metres on a sphere of radius 6371008.8 m, never across a gap between segments. distanceToleranceM is 0.1 % (at least 1 m) and applies only to spherical haversine on that radius. WGS84 differs from this sphere at 61.5 N by about 0.2 % along a meridian and about 0.4 % along a parallel, so a core using an ellipsoid or another radius needs its own tolerance.',
            ascent: 'ascentM and descentM are the plain sums of height differences and appear only where the file is built to give an exact answer. Noisy files give only minEleM and maxEleM.',
        },
        fixtures: Object.fromEntries(
            fixtures.map(({ name, path, committed, purpose, expect, bytes, sha256, facts }) => [
                name,
                { path, committed, purpose, expect, bytes, sha256, facts },
            ]),
        ),
    };
    return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** Writes `fixtures` (and the manifest, when asked) under `root`, creating directories as needed. */
function writeFiles(root, fixtures, manifest) {
    const files = fixtures.map((fixture) => [fixture.path, fixture.content]);
    if (manifest !== undefined) files.push([MANIFEST_PATH, manifest]);
    for (const [path, content] of files) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), content);
        console.log(`wrote ${path}`);
    }
}

const USAGE = `Usage: node tests/fixtures/generate.mjs [--only <name>] [--out <dir>]
  --only <name>  write just that fixture (one of: ${DEFINITIONS.map((definition) => definition.name).join(', ')})
  --out <dir>    write under <dir> instead of the repository`;

/** Reads the command line into `{ only, out }`, throwing an `Error` with the reason when it is not understood. */
function parseArguments(args) {
    const parsed = {};
    for (let i = 0; i < args.length; i++) {
        const flag = args[i];
        if (flag !== '--only' && flag !== '--out') throw new Error(`Unknown argument "${flag}".`);
        const value = args[++i];
        if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value.`);
        parsed[flag.slice(2)] = value;
    }
    if (parsed.only !== undefined && !DEFINITIONS.some((definition) => definition.name === parsed.only)) {
        throw new Error(`No fixture called "${parsed.only}".`);
    }
    return parsed;
}

/** The command line: see the top of this file. Anything it does not understand is refused before any file is written. */
function main(args) {
    let options;
    try {
        options = parseArguments(args);
    } catch (error) {
        console.error(`${error.message}\n${USAGE}`);
        process.exitCode = 1;
        return;
    }
    const root = options.out === undefined ? ROOT : resolve(options.out);
    const fixtures = buildFixtures();

    if (options.only === undefined) {
        writeFiles(
            root,
            fixtures.filter((fixture) => fixture.committed),
            renderManifest(fixtures),
        );
    } else {
        writeFiles(
            root,
            fixtures.filter((fixture) => fixture.name === options.only),
        );
    }
}

// Run as a script, not when the tests import the functions above.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
