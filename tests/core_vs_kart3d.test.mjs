/**
 * The Rust core (`crates/turlink-core`) against kart3d, on every committed fixture.
 *
 * The page shows the core's numbers. This test runs both on the same files and states exactly where
 * they agree and where, by design, they differ.
 *
 *   - Distance agrees to rounding on every fixture (the same haversine on the same sphere, so well
 *     inside 0.1 %). That includes the example trip's deliberate GPS spike: neither side drops it,
 *     because dropping a point is the visitor's decision, so both say the manifest's `distanceM`.
 *   - The time from the first to the last point agrees everywhere.
 *   - Highest point, ascent and descent DIFFER where the height profile wobbles or turns. kart3d
 *     takes the raw heights; the core smooths a recording's first (`docs/map-screen.md`, R48: a
 *     median and then a mean over up to 15 s each side), which shaves the top of each peak and the
 *     bottom of each valley. A line without times is planned, and keeps the five-point median for its
 *     climb and the file's own highest point. `HIGHEST_DIFFERENCES` and `ASCENT_DIFFERENCES` record
 *     every fixture where that shows. The numbers are exact because the fixtures are synthetic, so a
 *     change to either side that moves one fails here and has to be explained, not waved through.
 *   - A planned route (`<rte>`) is refused by kart3d ("no track") and measured by the core.
 *   - A time that is not on the calendar (2026-02-30, T24:00:00) is rolled over by V8's
 *     `Date.parse`, which kart3d uses, and is "no time" in the core.
 *
 * The core is run through `cargo run -p turlink-core --example stats`, which needs a Rust toolchain.
 * `make verify` and the CI `rust` and `frontend` jobs have one (the `frontend` job installs it for
 * this test). Where cargo is missing the tests say so and skip rather than pass for nothing, so a
 * job that is meant to run them must install it.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ROOT } from './fixtures/generate.mjs';
import { parseGpx } from '../node_modules/kart3d/dist/core/gpx.js';
import { computeStats } from '../node_modules/kart3d/dist/core/stats.js';

const manifest = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/manifest.json'), 'utf8')).fixtures;
const committed = Object.entries(manifest).filter(([, entry]) => entry.committed);
const okFixtures = committed.filter(([, entry]) => entry.expect === 'ok').map(([name]) => name);
const refusedFixtures = committed.filter(([, entry]) => entry.expect !== 'ok').map(([name]) => name);

const haveCargo = spawnSync('cargo', ['--version'], { cwd: ROOT }).status === 0;
const skip = haveCargo ? false : 'cargo is not installed here, so the Rust core cannot be run';

/** What the core says about each file, one JSON object per path (one cargo run for all of them). */
function runCore(paths) {
    const stdout = execFileSync(
        'cargo',
        ['run', '--quiet', '-p', 'turlink-core', '--example', 'stats', '--', ...paths],
        {
            cwd: ROOT,
            encoding: 'utf8',
            maxBuffer: 256 * 1024 * 1024,
        },
    );
    return stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
}

/** What the core says about each committed fixture, by name. */
let coreOutput;
function core(name) {
    if (!coreOutput) {
        const names = committed.map(([fixture]) => fixture);
        coreOutput = Object.fromEntries(runCore(names.map((n) => manifest[n].path)).map((line, i) => [names[i], line]));
    }
    return coreOutput[name];
}

/** Runs the core on GPX text that is not a fixture, through a temporary file. */
function coreOnText(gpx) {
    const directory = mkdtempSync(join(tmpdir(), 'turlink-core-'));
    try {
        const path = join(directory, 'input.gpx');
        writeFileSync(path, gpx);
        return runCore([path])[0];
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

/**
 * A fixture as text, decoded the way its declaration says (kart3d is given text, and the page's reader
 * used to be given text decoded by the browser as UTF-8, which is why a Latin-1 file was never right there).
 */
const text = (name) =>
    new TextDecoder(manifest[name].facts.encoding ?? 'utf-8').decode(readFileSync(join(ROOT, manifest[name].path)));
const kart3d = (name) => computeStats(parseGpx(text(name)));
/** `ours - theirs` rounded to 0.1 m. (`+ 0` turns a negative zero into 0, which `assert.equal` tells apart.) */
const difference = (ours, theirs) => Math.round((ours - theirs) * 10) / 10 + 0;

/**
 * Where the core's highest point differs from kart3d's, as `core - kart3d` in metres rounded to 0.1:
 * the smoothing takes the top off a recording's highest reading. Every fixture not listed agrees.
 */
const HIGHEST_DIFFERENCES = {
    jotunheimen: -1,
    'out-and-back': -0.1,
    'two-segments': -0.2,
    waypoints: -0.4,
    latin1: -1,
    'windows-1252': -1,
    'sensors-v1': -0.2,
    'sensors-v2': -0.2,
};

/**
 * Where the core's ascent and descent differ from kart3d's, as `core - kart3d` in metres rounded to
 * 0.1. Every fixture not listed has the same ascent and descent in both.
 */
const ASCENT_DIFFERENCES = {
    // Up 10 m a point, down 7.5, up 6: the median reads the peak (500) as 490 and the valley (350)
    // as 357.5. kart3d says 640 up, 150 down; the core 622.5 and 132.5.
    'meridian-line': { ascent: -17.5, descent: -17.5 },
    // 2,820 points of a terrain-fed climb with small ridges: many shaved tops and bottoms.
    jotunheimen: { ascent: -77, descent: -75.4 },
    // Out and back over the same points: the turn at the far end is a peak.
    'out-and-back': { ascent: -7, descent: -7 },
    // Two segments, each with a peak in the middle of it.
    'two-segments': { ascent: -4, descent: -4 },
    // Small changes where the smoothing moves which height the 3 m threshold last counted from.
    loop: { ascent: -0.1, descent: -0.1 },
    spain: { ascent: 0.3, descent: 0.3 },
    'spikes-timed': { ascent: 0.3, descent: 1.5 },
    waypoints: { ascent: 0.5, descent: 0.5 },
    latin1: { ascent: -0.6, descent: -0.6 },
    'windows-1252': { ascent: -0.6, descent: -0.6 },
    'sensors-v1': { ascent: -0.2, descent: -0.2 },
    'sensors-v2': { ascent: -0.2, descent: -0.2 },
};

test('the core and kart3d have the same fixtures to compare', { skip }, () => {
    assert.ok(okFixtures.length >= 12, `only ${okFixtures.length} fixtures`);
    assert.ok(okFixtures.includes('jotunheimen') && okFixtures.includes('two-segments'));
});

for (const name of okFixtures.filter((fixture) => manifest[fixture].facts.kind === 'track')) {
    test(`the core and kart3d agree on ${name}, except where they differ by design`, { skip }, () => {
        const ours = core(name);
        assert.equal(ours.ok, true);
        const theirs = kart3d(name);
        const stats = ours.stats;

        // Distance: within 0.1 %, and in fact to rounding, and the manifest's.
        assert.ok(
            Math.abs(stats.distanceM - theirs.distance_m) / theirs.distance_m <= 0.001,
            `${name}: ${stats.distanceM} against ${theirs.distance_m}`,
        );
        assert.ok(Math.abs(stats.distanceM - theirs.distance_m) < 1e-6, `${name}: to rounding`);
        const facts = manifest[name].facts;
        assert.ok(Math.abs(stats.distanceM - facts.distanceM) <= facts.distanceToleranceM, `${name}: the manifest`);

        // Highest point: equal, or off by exactly the recorded amount. The first-to-last time: the same.
        assert.equal(stats.highestM === undefined, theirs.max_alt_m === undefined);
        if (theirs.max_alt_m !== undefined) {
            assert.equal(
                difference(stats.highestM, theirs.max_alt_m),
                HIGHEST_DIFFERENCES[name] ?? 0,
                `${name}: highest`,
            );
        }
        // One timed point: kart3d says 0 s ("no time passed"), the core says nothing (a duration needs two).
        if (name === 'one-timed-point') {
            assert.equal(theirs.duration_s, 0);
            assert.equal(stats.elapsedS, undefined);
        } else {
            assert.equal(stats.elapsedS ?? null, theirs.duration_s ?? null);
        }
        // Unknown on one side is unknown on the other.
        assert.equal(stats.ascentM === undefined, theirs.ascent_m === undefined);

        // Ascent and descent: equal, or off by exactly the recorded amount.
        const expected = ASCENT_DIFFERENCES[name] ?? { ascent: 0, descent: 0 };
        if (theirs.ascent_m !== undefined) {
            assert.equal(difference(stats.ascentM, theirs.ascent_m), expected.ascent, `${name}: ascent`);
            assert.equal(difference(stats.descentM, theirs.descent_m), expected.descent, `${name}: descent`);
        }
    });
}

test('the core measures a planned route that kart3d refuses', { skip }, () => {
    assert.throws(() => kart3d('route-only'), { code: 'no_track' });
    const stats = core('route-only').stats;
    const facts = manifest['route-only'].facts;
    assert.equal(stats.routes.length, 1);
    assert.equal(stats.distanceM, undefined, 'nothing was walked, so the trip has no totals of its own');
    assert.ok(Math.abs(stats.routes[0].distanceM - facts.distanceM) <= facts.distanceToleranceM);
    assert.equal(stats.routes[0].highestM, facts.maxEleM);
    assert.equal(stats.routes[0].durationS, undefined, 'a plan has no time');
});

test('the core refuses what kart3d refuses, with the same code', { skip }, () => {
    for (const name of refusedFixtures) {
        const ours = core(name);
        assert.equal(ours.ok, false, name);
        // The page checks for an empty file before kart3d sees it (resources/js/gpx/parse.ts), and the
        // core does the same; every other refusal has kart3d's own code.
        // A bare DOCTYPE is the one file kart3d accepts and the core refuses (see the test below).
        const expected =
            name === 'empty'
                ? 'empty'
                : name === 'harmless-doctype'
                  ? 'unsupported_doctype'
                  : name === 'utf-16'
                    ? 'unsupported_encoding'
                    : (() => {
                          try {
                              parseGpx(text(name));
                          } catch (error) {
                              return error.code;
                          }
                          throw new Error(`kart3d accepted ${name}`);
                      })();
        assert.equal(ours.code, expected, name);
    }
});

test('a UTF-16 file is refused by the core with its own code, and the Latin-1 ones open in both', { skip }, () => {
    // kart3d is handed text the caller decoded, so it has no opinion on encodings: given a UTF-16 file
    // decoded as UTF-16 it reads it. The core is handed the bytes and says what it cannot read.
    assert.doesNotThrow(() => parseGpx(text('utf-16')));
    assert.equal(core('utf-16').code, 'unsupported_encoding');
    // The Latin-1 and windows-1252 files give the core and kart3d (given text decoded as declared) the same walk.
    for (const name of ['latin1', 'windows-1252']) {
        assert.ok(Math.abs(core(name).stats.distanceM - kart3d(name).distance_m) < 1e-6, name);
    }
});

test('a GPX with a harmless DOCTYPE opens in kart3d and is refused by the core', { skip }, () => {
    // The one deliberate difference in what is accepted: GPX has no use for a DOCTYPE, and refusing
    // them all is simpler to prove safe than telling harmless ones from entity attacks. The page now
    // says "unsupported" for such a file (tests/browser/viewer.spec.ts), from the fixture.
    assert.doesNotThrow(() => parseGpx(text('harmless-doctype')));
    assert.equal(core('harmless-doctype').code, 'unsupported_doctype');
    // ...and so it does for the same bytes as a file the test writes.
    const gpx =
        '<!DOCTYPE gpx><gpx><trk><trkseg><trkpt lat="61" lon="8"/><trkpt lat="61.1" lon="8"/></trkseg></trk></gpx>';
    assert.doesNotThrow(() => parseGpx(gpx));
    assert.equal(coreOnText(gpx).code, 'unsupported_doctype');
});

test('a time that is not on the calendar is a time in kart3d (V8 rolls it over) and none in the core', { skip }, () => {
    // `Date.parse` reads 2026-02-30 as 2 March and T24:00:00 as midnight of the next day; the core
    // says "no time" for both. Two timed points 100 s apart, one of them on such a date.
    const gpx = (first, second) =>
        `<gpx><trk><trkseg>
           <trkpt lat="61.5" lon="8.8"><time>${first}</time></trkpt>
           <trkpt lat="61.5009" lon="8.8"><time>${second}</time></trkpt>
         </trkseg></trk></gpx>`;
    for (const [impossible, rolledOver] of [
        ['2026-02-30T10:00:00Z', '2026-03-02T10:00:00Z'],
        ['2026-07-04T24:00:00Z', '2026-07-05T00:00:00Z'],
    ]) {
        const text = gpx(impossible, '2026-12-31T00:00:00Z');
        const ours = coreOnText(text);
        assert.equal(ours.ok, true);
        // kart3d: the impossible time is the rolled-over one, so there is a duration between the two.
        assert.equal(
            computeStats(parseGpx(text)).duration_s,
            (Date.parse('2026-12-31T00:00:00Z') - Date.parse(rolledOver)) / 1000,
            impossible,
        );
        // The core: that point has no time, so one timed point is no duration.
        assert.equal(ours.stats.durationS, undefined, impossible);
        assert.equal(ours.stats.elapsedS, undefined, impossible);
    }
    // The same two shapes on a real date agree (nothing else differs).
    const fine = gpx('2026-07-04T06:30:00Z', '2026-07-04T06:31:40Z');
    assert.equal(coreOnText(fine).stats.durationS, computeStats(parseGpx(fine)).duration_s);
});
