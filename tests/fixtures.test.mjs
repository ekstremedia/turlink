/**
 * The synthetic GPX fixtures are reproducible, and their manifest tells the truth.
 *
 * `tests/fixtures/generate.mjs` makes every GPX file the tests, the measurements and the
 * example-trip button use. The committed copies must be byte for byte what the script makes now
 * (so nobody edits a fixture by hand or forgets to regenerate), the script must give the same bytes
 * on every run, and the facts in `tests/fixtures/manifest.json` must hold for the files as written.
 * The facts are checked here with a separate, deliberately crude reading of the XML, so a bug in
 * the generator's own measuring cannot agree with itself.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { buildFixtures, exampleTripPoints, MANIFEST_PATH, renderManifest, ROOT } from './fixtures/generate.mjs';
import { renderTable, sampleHeights, terrainArchive, TERRAIN_TABLE_PATH } from './fixtures/terrain.mjs';

const fixtures = buildFixtures();
const byName = Object.fromEntries(fixtures.map((fixture) => [fixture.name, fixture]));
const committed = fixtures.filter((fixture) => fixture.committed);
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const iso = (seconds) => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
// By loops, not `Math.min(...list)`, which fails on a list of 100,000 or more.
const lowest = (values) => values.reduce((low, value) => Math.min(low, value), Infinity);
const highest = (values) => values.reduce((high, value) => Math.max(high, value), -Infinity);

const { DOMParser } = new JSDOM('').window;

/** The document a real XML parser makes of `xml`, and whether it found the text well-formed. */
function parseXml(xml) {
    const document = new DOMParser().parseFromString(xml, 'application/xml');
    return { document, wellFormed: document.getElementsByTagName('parsererror').length === 0 };
}

/** Latitude, longitude, height and time of every `<trkpt>`/`<rtept>` in `gpx`, in file order. */
function readPoints(gpx, element = 'trkpt') {
    const points = [];
    for (const match of gpx.matchAll(new RegExp(`<${element} lat="([^"]+)" lon="([^"]+)">(.*?)</${element}>`, 'g'))) {
        const ele = match[3].match(/<ele>([^<]+)<\/ele>/);
        const time = match[3].match(/<time>([^<]+)<\/time>/);
        points.push({
            lat: Number(match[1]),
            lon: Number(match[2]),
            ele: ele && Number(ele[1]),
            time: time && Date.parse(time[1]) / 1000,
        });
    }
    return points;
}

/** Great-circle metres on the sphere the manifest names, written out again here on purpose. */
function metres(a, b) {
    const rad = Math.PI / 180;
    const h =
        Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
        Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lon - a.lon) * rad) / 2) ** 2;
    return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
}

const length = (points) => points.slice(1).reduce((sum, point, i) => sum + metres(points[i], point), 0);

test('the committed files are exactly what the script makes', () => {
    // Compared as bytes: some fixtures are not UTF-8 (latin1, windows-1252, utf-16).
    for (const fixture of committed) {
        assert.ok(
            readFileSync(join(ROOT, fixture.path)).equals(Buffer.from(fixture.content)),
            `${fixture.path} is stale: run "npm run fixtures"`,
        );
    }
    assert.equal(read(MANIFEST_PATH), renderManifest(fixtures), 'manifest.json is stale: run "npm run fixtures"');
});

test('no committed fixture is left over from a fixture the script no longer makes', () => {
    const expected = committed.filter((fixture) => fixture.path.startsWith('tests/fixtures/gpx/'));
    const onDisk = readdirSync(join(ROOT, 'tests/fixtures/gpx')).map((file) => `tests/fixtures/gpx/${file}`);
    assert.deepEqual(onDisk.sort(), expected.map((fixture) => fixture.path).sort());

    // No fixture is served to the browser: the one file there is the trip behind "Try the example trip".
    assert.deepEqual(readdirSync(join(ROOT, 'public/examples')), ['trollstien.gpx']);
});

test('the command line refuses what it does not understand and writes nothing', () => {
    const out = mkdtempSync(join(tmpdir(), 'turlink-fixtures-'));
    try {
        for (const args of [
            ['--out'],
            ['--only'],
            ['--only', '--out', out],
            ['--only', 'no-such-fixture', '--out', out],
            ['--bogus', '--out', out],
            ['loop', '--out', out],
        ]) {
            const run = spawnSync(process.execPath, [join(ROOT, 'tests/fixtures/generate.mjs'), ...args], {
                encoding: 'utf8',
            });
            assert.equal(run.status, 1, `${args.join(' ')} should fail`);
            assert.match(run.stderr, /Usage: node tests\/fixtures\/generate\.mjs/, args.join(' '));
            assert.equal(run.stdout, '', `${args.join(' ')} must write nothing`);
        }
        assert.deepEqual(readdirSync(out), []);
    } finally {
        rmSync(out, { recursive: true, force: true });
    }
});

test('the same seed gives the same bytes, in this process and in a fresh one', () => {
    for (const [i, fixture] of buildFixtures().entries()) {
        assert.ok(Buffer.from(fixture.content).equals(Buffer.from(fixtures[i].content)), fixture.name);
    }
    const out = mkdtempSync(join(tmpdir(), 'turlink-fixtures-'));
    try {
        execFileSync(process.execPath, [join(ROOT, 'tests/fixtures/generate.mjs'), '--out', out], { stdio: 'pipe' });
        for (const fixture of committed) {
            assert.ok(readFileSync(join(out, fixture.path)).equals(Buffer.from(fixture.content)), fixture.name);
        }
    } finally {
        rmSync(out, { recursive: true, force: true });
    }
});

test('the big tracks are made on demand, never committed, and are deterministic', () => {
    const gitignore = read('.gitignore').split('\n');
    assert.ok(gitignore.includes('/tests/fixtures/generated/'), 'the generated directory must be git-ignored');

    // `big` is exactly at the viewer's warning threshold and `over-limit` one point above it, so
    // the browser tests cover both sides of the boundary.
    for (const [name, count] of [
        ['big', 100_000],
        ['over-limit', 100_001],
    ]) {
        const fixture = byName[name];
        assert.equal(fixture.committed, false, name);
        assert.equal(fixture.content.match(/<trkpt /g).length, count, name);
        assert.equal(fixture.facts.pointCount, count, name);
        assert.equal(sha256(fixture.content), buildFixtures().find((other) => other.name === name).sha256, name);
        assert.equal(fixture.path.startsWith('tests/fixtures/generated/'), true, name);
        assert.ok(fixture.bytes < 20 * 1024 * 1024, `${name} must stay under the viewer's 20 MB limit`);
    }

    const out = mkdtempSync(join(tmpdir(), 'turlink-fixtures-'));
    try {
        execFileSync(process.execPath, [join(ROOT, 'tests/fixtures/generate.mjs'), '--only', 'big', '--out', out], {
            stdio: 'pipe',
        });
        assert.equal(sha256(readFileSync(join(out, byName.big.path), 'utf8')), byName.big.sha256);
        assert.deepEqual(readdirSync(join(out, 'tests/fixtures')), ['generated'], '--only writes just that file');
        assert.deepEqual(readdirSync(join(out, 'tests/fixtures/generated')), ['big.gpx']);
    } finally {
        rmSync(out, { recursive: true, force: true });
    }
});

test('the committed set stays small, the example trip a few hundred kilobytes at most', () => {
    const total = committed.reduce((sum, fixture) => sum + statSync(join(ROOT, fixture.path)).size, 0);
    assert.ok(total < 1_000_000, `committed fixtures are ${total} bytes`);
    assert.ok(statSync(join(ROOT, byName.jotunheimen.path)).size < 400_000);
    // The one a visitor opens is fetched on a press, and kept by the service worker with the tool.
    assert.ok(statSync(join(ROOT, 'public/examples/trollstien.gpx')).size < 400_000);
});

test('every manifest entry describes its file: size, hash, purpose and how a parser should treat it', () => {
    const manifest = JSON.parse(read(MANIFEST_PATH));
    assert.deepEqual(Object.keys(manifest.fixtures).sort(), fixtures.map((fixture) => fixture.name).sort());
    for (const [name, entry] of Object.entries(manifest.fixtures)) {
        const { content } = byName[name];
        assert.equal(entry.bytes, Buffer.byteLength(content), name);
        assert.equal(entry.sha256, sha256(content), name);
        assert.match(entry.purpose, /\S/, `${name} needs a purpose`);
        assert.ok(
            ['ok', 'empty', 'malformed', 'doctype', 'encoding', 'not-gpx', 'invalid-coordinate', 'no-track'].includes(
                entry.expect,
            ),
            name,
        );
        assert.equal(typeof entry.committed, 'boolean', name);
    }
});

test('the facts about the readable files match what is in the files', () => {
    // A file of waypoints only has no line to measure; it has its own test below.
    for (const fixture of fixtures.filter((f) => f.expect === 'ok' && f.facts.kind !== 'waypoints')) {
        const { facts, name } = fixture;
        // A file in an older encoding is bytes, not a string. Everything these checks look at is ASCII
        // (the markup and the numbers), so reading the bytes as Latin-1 text is exact for them.
        const content = typeof fixture.content === 'string' ? fixture.content : fixture.content.toString('latin1');
        assert.equal(parseXml(content).wellFormed, true, `${name} must be well-formed XML`);

        const tracks = facts.kind === 'route' ? readPoints(content, 'rtept') : readPoints(content);
        assert.equal(tracks.length, facts.pointCount, `${name}: pointCount`);
        assert.equal((content.match(/<trkseg>/g) ?? []).length, facts.segmentCount, `${name}: segmentCount`);
        assert.equal(
            facts.hasHeights,
            tracks.every((p) => p.ele !== null),
            `${name}: hasHeights`,
        );
        assert.equal(
            facts.hasTimes,
            tracks.every((p) => p.time !== null),
            `${name}: hasTimes`,
        );
        assert.equal(content.includes('<ele>'), facts.hasHeights, `${name}: no heights at all or all of them`);
        // No times at all, all of them, or the one file that has exactly `timedPoints` of them.
        const timed = (content.match(/<time>/g) ?? []).length;
        assert.equal(timed, facts.timedPoints ?? (facts.hasTimes ? facts.pointCount : 0), `${name}: times`);
        assert.equal(content.includes('<rte>'), facts.kind === 'route', `${name}: kind`);

        // Distance, summed segment by segment: never across a gap.
        const segments = content
            .split('</trkseg>')
            .slice(0, -1)
            .map((part) => readPoints(part));
        const distance = facts.kind === 'route' ? length(tracks) : segments.reduce((sum, seg) => sum + length(seg), 0);
        assert.ok(Math.abs(distance - facts.distanceM) <= 0.2, `${name}: ${distance} against ${facts.distanceM}`);
        assert.ok(facts.distanceToleranceM >= 1, name);
        if (facts.segments) {
            assert.deepEqual(
                facts.segments.map((segment) => segment.pointCount),
                segments.map((segment) => segment.length),
                name,
            );
            for (const [i, segment] of segments.entries()) {
                assert.ok(Math.abs(length(segment) - facts.segments[i].distanceM) <= 0.2, `${name}: segment ${i}`);
            }
        }

        // Heights and times, read back from the bytes.
        if (facts.hasHeights) {
            assert.equal(lowest(tracks.map((p) => p.ele)), facts.minEleM, `${name}: minEleM`);
            assert.equal(highest(tracks.map((p) => p.ele)), facts.maxEleM, `${name}: maxEleM`);
        } else {
            assert.equal('minEleM' in facts || 'maxEleM' in facts, false, `${name}: no heights, no extremes`);
        }
        if (facts.hasTimes) {
            assert.equal(iso(tracks[0].time), facts.startTime, `${name}: startTime`);
            assert.equal(iso(tracks.at(-1).time), facts.endTime, `${name}: endTime`);
            assert.equal(tracks.at(-1).time - tracks[0].time, facts.durationS, `${name}: durationS`);
        } else {
            assert.equal('durationS' in facts, false, `${name}: no times, no duration`);
        }
    }
});

test('the meridian line is 0.1 degrees of latitude and carries a known climb', () => {
    const { content, facts } = byName['meridian-line'];
    const points = readPoints(content);
    assert.ok(
        points.every((p) => p.lon === points[0].lon),
        'every point on one meridian',
    );
    // One degree of latitude on this sphere is R * pi / 180: the answer without any generator code.
    const expected = 0.1 * ((6371008.8 * Math.PI) / 180);
    assert.ok(
        Math.abs(facts.distanceM - expected) <= facts.distanceToleranceM,
        `${facts.distanceM} against ${expected}`,
    );
    assert.equal(facts.distanceToleranceM, 1);

    const steps = points.slice(1).map((p, i) => Math.round((p.ele - points[i].ele) * 10) / 10);
    assert.equal(
        steps
            .filter((s) => s > 0)
            .reduce((a, b) => a + b, 0)
            .toFixed(1),
        '640.0',
    );
    assert.equal(
        steps
            .filter((s) => s < 0)
            .reduce((a, b) => a + b, 0)
            .toFixed(1),
        '-150.0',
    );
    assert.deepEqual([facts.ascentM, facts.descentM, facts.minEleM, facts.maxEleM], [640, 150, 100, 590]);
    assert.equal(facts.durationS, points.at(-1).time - points[0].time);
});

test('the example trip has one spike and one pause, where the manifest says', () => {
    const { content, facts } = byName.jotunheimen;
    const points = readPoints(content);
    assert.ok(points.length >= 2000 && points.length <= 5000, 'a few thousand points');
    assert.ok(facts.distanceWithoutSpikeM > 8000 && facts.distanceWithoutSpikeM < 12_000, 'a walk of 8 to 12 km');
    assert.ok(
        points.every((p) => p.lat > 61.4 && p.lat < 61.6 && p.lon > 8.4 && p.lon < 8.9),
        'in Jotunheimen',
    );
    assert.ok(facts.maxEleM - facts.minEleM > 400, 'a climb of several hundred metres');

    // Speed between neighbours: the spike is the only impossible one.
    const speeds = points.slice(1).map((p, i) => metres(points[i], p) / (p.time - points[i].time));
    const fast = speeds.flatMap((speed, i) => (speed > 20 ? [i] : []));
    assert.deepEqual(fast, [facts.spike.index - 1, facts.spike.index], 'both legs of the spike, nothing else');
    assert.ok(facts.spike.impliedSpeedMS > 100);
    const spike = points[facts.spike.index];
    const around = points[facts.spike.index - 1];
    assert.ok(metres(spike, around) > 1000 && metres(spike, around) < 2000, 'a kilometre or two off the path');

    // Dwell: many points within a few metres, over minutes.
    const { startIndex, endIndex } = facts.pause;
    const centre = points[startIndex];
    for (let i = startIndex; i <= endIndex; i++) {
        assert.ok(metres(centre, points[i]) <= facts.pause.radiusM, `point ${i} outside the pause radius`);
    }
    assert.ok(facts.pause.radiusM <= 10);
    assert.ok(endIndex - startIndex >= 60);
    assert.equal(points[endIndex].time - points[startIndex].time, facts.pause.durationS);
    assert.equal(iso(points[startIndex].time), facts.pause.startTime);
    assert.equal(iso(points[endIndex].time), facts.pause.endTime);
    assert.ok(facts.pause.durationS >= 300);
    assert.ok(facts.spike.index < startIndex, 'the spike is not inside the pause');
    // Moving on after the pause: the next point is a real step away or more.
    assert.ok(metres(centre, points[endIndex + 3]) > facts.pause.radiusM);

    // Intervals as a phone records them: seconds, never more than ten.
    const gaps = points.slice(1).map((p, i) => p.time - points[i].time);
    assert.ok(lowest(gaps) >= 1 && highest(gaps) <= 10);

    // Distance without the spike is shorter, and the manifest says by how much.
    const clean = points.filter((_, i) => i !== facts.spike.index);
    assert.ok(Math.abs(length(clean) - facts.distanceWithoutSpikeM) <= 0.2);
    assert.ok(facts.distanceM - facts.distanceWithoutSpikeM > 1000);
});

test('the loop closes, the out-and-back retraces itself and the gap is a gap', () => {
    const loop = readPoints(byName.loop.content);
    assert.deepEqual([loop.at(-1).lat, loop.at(-1).lon], [loop[0].lat, loop[0].lon]);
    assert.equal(byName.loop.facts.closed, true);

    const trip = readPoints(byName['out-and-back'].content);
    const turn = byName['out-and-back'].facts.turnIndex;
    assert.equal(trip.length, 2 * turn + 1);
    for (let i = 0; i <= turn; i++) {
        assert.deepEqual([trip[turn + i].lat, trip[turn + i].lon], [trip[turn - i].lat, trip[turn - i].lon]);
    }
    assert.ok(
        trip.every((p, i) => i === 0 || p.time > trip[i - 1].time),
        'time keeps going on the way back',
    );

    const { facts, content } = byName['two-segments'];
    const [first, second] = content
        .split('</trkseg>')
        .slice(0, -1)
        .map((part) => readPoints(part));
    assert.equal(Math.round(metres(first.at(-1), second[0])), Math.round(facts.gapM));
    assert.ok(facts.gapM > 1000);
    assert.equal(second[0].time - first.at(-1).time, facts.gapS);
    assert.ok(Math.abs(facts.distanceM - (length(first) + length(second))) <= 0.2, 'nothing counted across the gap');
});

test('the files with something missing miss exactly that', () => {
    assert.equal(byName['no-heights'].facts.hasHeights, false);
    assert.equal(byName['no-heights'].facts.hasTimes, true);
    assert.equal(byName['no-times'].facts.hasTimes, false);
    assert.equal(byName['no-times'].facts.hasHeights, true);

    const route = byName['route-only'];
    assert.equal(route.content.includes('<trk>'), false);
    assert.equal(route.facts.kind, 'route');
    assert.equal(route.facts.hasTimes, false);
    assert.equal(route.facts.hasHeights, true);
});

test('the file of waypoints only has places and no line, and one timed point is one', () => {
    const { content, facts } = byName['waypoints-only'];
    assert.equal(parseXml(content).wellFormed, true);
    assert.equal(facts.kind, 'waypoints');
    assert.equal(content.includes('<trk>') || content.includes('<rte>'), false);
    const { document } = parseXml(content);
    const names = [...document.getElementsByTagName('wpt')].map(
        (wpt) => wpt.getElementsByTagName('name')[0]?.textContent ?? null,
    );
    assert.deepEqual(
        names,
        facts.waypoints.map((waypoint) => waypoint.name),
    );
    assert.equal(names.at(-1), null, 'one place with no name');
    assert.ok(names.some((name) => name?.includes('&')) && content.includes('&amp;'));

    const one = byName['one-timed-point'];
    assert.equal((one.content.match(/<time>/g) ?? []).length, 1);
    assert.equal(one.facts.hasTimes, false);
    assert.equal('durationS' in one.facts, false);
    assert.ok(one.facts.pointCount > 10);
});

test('a bare DOCTYPE with no entity is a file the viewer must refuse too', () => {
    const { content, expect } = byName['harmless-doctype'];
    assert.equal(expect, 'doctype');
    assert.match(content, /<!DOCTYPE gpx>/);
    assert.equal(/<!ENTITY|SYSTEM|PUBLIC/.test(content), false, 'nothing declared, nothing external');
    assert.equal(parseXml(content).wellFormed, true);
});

test('the encoded files are really in the encoding their declaration names, byte by byte', () => {
    const { latin1, 'windows-1252': cp1252, 'utf-16': utf16 } = byName;
    for (const fixture of [latin1, cp1252, utf16]) {
        assert.ok(Buffer.isBuffer(fixture.content), `${fixture.name} is bytes`);
        // Not UTF-8: a real UTF-8 decoder must refuse it, or the file would prove nothing.
        assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(fixture.content), fixture.name);
    }
    // Latin-1: one byte per letter, the byte being the letter's number.
    const latin = latin1.content.toString('latin1');
    assert.match(latin, /encoding="ISO-8859-1"/);
    assert.ok(latin.includes('Bj\u00f8rnstad rundt'), 'a one-byte \u00f8 in the name');
    assert.ok(latin.includes('\u00c6rfugl &amp; \u00c5sen'));
    assert.ok(latin1.content.includes(Buffer.from([0xf8])) && !latin1.content.includes(Buffer.from([0xc3, 0xb8])));
    // windows-1252: the euro sign, the curly quotes and the dashes are single bytes in 0x80-0x9F.
    const win = cp1252.content;
    for (const byte of [0x80, 0x92, 0x93, 0x94, 0x96])
        assert.ok(win.includes(Buffer.from([byte])), `0x${byte.toString(16)}`);
    assert.match(win.toString('latin1'), /encoding="windows-1252"/);
    // UTF-16: a byte order mark, then two bytes per character.
    assert.deepEqual([...utf16.content.subarray(0, 2)], [0xff, 0xfe]);
    assert.ok(utf16.content.toString('utf16le').includes('encoding="UTF-16"'));
    assert.equal(utf16.expect, 'encoding');
    // The names the files promise are what the text holds, for the tests that compare them.
    assert.equal(latin1.facts.tripName, 'Bj\u00f8rnstad rundt');
    assert.deepEqual(cp1252.facts.waypointNames, ['Rast \u201cved elva\u201d', 'Stein\u2019s plass']);
});

test('waypoints are listed with their names, escaped as XML, and the summit is the track maximum', () => {
    const { content, facts } = byName.waypoints;
    // Names and heights as an XML parser reads them: the escapes are undone.
    const { document } = parseXml(content);
    const written = [...document.getElementsByTagName('wpt')].map((wpt) => ({
        name: wpt.getElementsByTagName('name')[0].textContent,
        lat: Number(wpt.getAttribute('lat')),
        lon: Number(wpt.getAttribute('lon')),
        eleM: Number(wpt.getElementsByTagName('ele')[0].textContent),
    }));
    assert.deepEqual(written, facts.waypoints);
    assert.ok(facts.waypoints.length >= 4);

    const track = readPoints(content);
    const summit = facts.waypoints.find((waypoint) => waypoint.name === 'Topp');
    const highestPoint = track.find((point) => point.ele === highest(track.map((p) => p.ele)));
    assert.deepEqual([summit.lat, summit.lon, summit.eleM], [highestPoint.lat, highestPoint.lon, highestPoint.ele]);
    assert.equal(summit.eleM, facts.maxEleM);
    assert.ok(
        facts.waypoints.some((w) => w.name.includes('&')),
        'a name that needs escaping',
    );
    assert.ok(content.includes('&amp;') && !content.includes('& '));
    assert.ok(
        facts.waypoints.some((w) => /[æøåÆØÅ]/.test(w.name)),
        'a name outside ASCII',
    );
});

test('heart rate, cadence and temperature sit in a declared Garmin extension namespace', () => {
    for (const [name, prefix, namespace] of [
        // Each version under the prefix the other is often seen with, so matching by prefix fails both ways.
        ['sensors-v1', 'ns3', 'http://www.garmin.com/xmlschemas/TrackPointExtension/v1'],
        ['sensors-v2', 'gpxtpx', 'http://www.garmin.com/xmlschemas/TrackPointExtension/v2'],
    ]) {
        const { content, facts } = byName[name];
        assert.ok(content.includes(`xmlns:${prefix}="${namespace}"`), `${name} declares ${prefix}`);
        const hr = [...content.matchAll(new RegExp(`<${prefix}:hr>(\\d+)</${prefix}:hr>`, 'g'))].map((m) =>
            Number(m[1]),
        );
        const cad = [...content.matchAll(new RegExp(`<${prefix}:cad>(\\d+)</${prefix}:cad>`, 'g'))].map((m) =>
            Number(m[1]),
        );
        const atemp = [...content.matchAll(new RegExp(`<${prefix}:atemp>([\\d.-]+)</${prefix}:atemp>`, 'g'))].map((m) =>
            Number(m[1]),
        );
        assert.equal(hr.length, facts.pointCount - facts.hrMissingIndices.length, name);
        assert.equal(cad.length, facts.pointCount, name);
        assert.equal(atemp.length, facts.pointCount, name);
        assert.deepEqual([lowest(hr), highest(hr)], [facts.hrMinBpm, facts.hrMaxBpm], name);
        assert.equal(highest(cad), facts.cadMax, name);
        assert.deepEqual([lowest(atemp), highest(atemp)], [facts.atempMinC, facts.atempMaxC], name);

        // The parser's view: the namespace is what identifies the elements, whatever the prefix.
        const { document } = parseXml(content);
        const inNamespace = document.getElementsByTagNameNS(namespace, 'hr');
        assert.equal(inNamespace.length, hr.length, `${name}: hr found by namespace`);
        assert.ok(facts.hrMissingIndices.length > 0, 'a sensor that drops out for a while');
    }
});

test('the broken files are broken in the way the manifest says', () => {
    assert.equal(byName.empty.content, '');
    assert.equal(byName.empty.expect, 'empty');

    assert.equal(byName.malformed.expect, 'malformed');
    assert.equal(parseXml(byName.malformed.content).wellFormed, false);
    assert.equal(parseXml(byName.empty.content).wellFormed, false);
    assert.ok(byName.malformed.content.startsWith('<?xml'), 'it looks like GPX until it breaks');

    const { content, expect } = byName.doctype;
    assert.equal(expect, 'doctype');
    assert.match(content, /<!DOCTYPE gpx \[[^\]]*<!ENTITY \w+ SYSTEM "file:\/\/\/[^"]*">/s);
    // Harmless: an entity that points nowhere real, never a file anyone has.
    assert.ok(!/passwd|etc\/|\.ssh|home\//.test(content));
});

test('the files a viewer must refuse each break in their own way', () => {
    // Not GPX: well-formed XML, another root element.
    const notGpx = byName['not-gpx'];
    assert.equal(notGpx.expect, 'not-gpx');
    const svg = parseXml(notGpx.content);
    assert.equal(svg.wellFormed, true);
    assert.equal(svg.document.documentElement.localName, 'svg');

    // An invalid coordinate: well-formed GPX with a latitude that is not a number.
    const invalid = byName['invalid-coordinate'];
    assert.equal(invalid.expect, 'invalid-coordinate');
    assert.equal(parseXml(invalid.content).wellFormed, true);
    const latitudes = [...invalid.content.matchAll(/<trkpt lat="([^"]*)"/g)].map((match) => match[1]);
    assert.equal(latitudes.length, 3);
    assert.ok(Number.isNaN(Number(latitudes[2])) && !latitudes.slice(0, 2).some((lat) => Number.isNaN(Number(lat))));

    // Nothing to show: a track that exists and has no points.
    const empty = byName['no-points'];
    assert.equal(empty.expect, 'no-track');
    assert.equal(parseXml(empty.content).wellFormed, true);
    assert.equal(empty.content.includes('<trk>'), true);
    assert.equal(empty.content.includes('<trkpt'), false);
});

test('no fixture names a host except the schema namespaces', () => {
    for (const { name, content } of fixtures) {
        assert.ok(
            !/https?:\/\/(?!www\.(topografix|garmin|w3)\.(com|org)\/)/.test(content),
            `${name} names a foreign host`,
        );
    }
});

test("the example trip sits on the terrain: its heights are the fixture tiles' heights, read again now", async () => {
    // The committed table is what sampling the terrain fixture at the committed path gives, byte for byte,
    // so it cannot drift from either, and sampling is deterministic.
    const { name, path } = terrainArchive();
    const heights = await sampleHeights(exampleTripPoints({ spiked: false }), path);
    assert.equal(
        read(TERRAIN_TABLE_PATH),
        renderTable(heights, name),
        'example-terrain.json is stale: run "node tests/fixtures/terrain.mjs"',
    );

    // And the file says those heights, point for point.
    const points = readPoints(byName.jotunheimen.content);
    assert.equal(points.length, heights.length);
    assert.deepEqual(
        points.map((point) => point.ele),
        heights,
    );
});

test('the example trip starts on the shore of Gjende, none of it on the lake, and climbs to a ridge', () => {
    // The terrain model gives a lake one flat height (Gjende: 984.5 m, docs/map-tiles.md). A walk that began on
    // the water read as a stretch of dead-level ground, so the start was moved to the shore: no point may be at
    // Gjende's level, and the opening stretch has no run of equal heights. (Further on the invented path still
    // crosses Bessvatnet, 1,372 m, for a long flat stretch.)
    const heights = readPoints(byName.jotunheimen.content).map((point) => point.ele);
    const lake = 984.5;
    assert.ok(
        Math.min(...heights) > lake + 1,
        `the lowest point is ${Math.min(...heights)} m, the lake is at ${lake} m`,
    );
    assert.ok(heights[0] < lake + 20, `the walk starts near the shore, at ${heights[0]} m`);
    const opening = heights.slice(0, 300);
    assert.ok(
        opening.every((height, i) => i < 4 || !opening.slice(i - 4, i).every((before) => before === height)),
        'five equal heights in a row near the start: that is water, or a bug',
    );
    assert.ok(highest(heights) > 1800 && highest(heights) < 2300);
    // Where the spike and the pause lie, which the core's tests read from the manifest.
    assert.equal(byName.jotunheimen.facts.spike.index, 1100);
    assert.deepEqual(
        [byName.jotunheimen.facts.pause.startIndex, byName.jotunheimen.facts.pause.endIndex],
        [1700, 1820],
    );
});

test('the Spain walk lies outside Norway, in the Sierra de Guadarrama, and is deterministic', () => {
    const { content, facts } = byName.spain;
    const points = readPoints(content);
    assert.equal(facts.outsideNorway, true);
    assert.equal(facts.country, 'ES');
    assert.ok(
        points.every((p) => p.lat > 40.7 && p.lat < 41 && p.lon > -4.1 && p.lon < -3.8),
        'near 40.85 N, 3.95 W',
    );
    assert.equal(sha256(content), buildFixtures().find((fixture) => fixture.name === 'spain').sha256);
});
