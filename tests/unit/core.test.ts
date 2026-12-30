// The page's side of the WebAssembly core, with the REAL module (`npm run build:wasm`): every fixture's
// numbers are the manifest's, a value the file cannot give is unknown and never zero, nothing is computed
// across a gap, and the three ways the core can fail each have their own answer.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
    loadCore,
    openGpx,
    readGpx,
    restoreGpx,
    type EditCommand,
    type ParseResult,
    type Session,
} from '../../resources/js/gpx/core';
import { BLANK_GPX } from '../../resources/js/gpx/blank';
import { journalEntry } from '../../resources/js/gpx/journal-entry';
import { problemFor } from '../../resources/js/gpx/problems';
import { hasHeights, transferables } from '../../resources/js/gpx/track';
import { INCOMPLETE_MODULE, TRAPPING_MODULE, UNLINKABLE_MODULE } from '../wasm-fixtures';
import { bytesOf, core, fixtureText, fixtureTrack, manifest, read, readFixture, trackFromGpx } from './support';

const trackFixtures = Object.entries(manifest).filter(
    ([name, entry]) => entry.expect === 'ok' && entry.facts.kind === 'track' && !['big', 'over-limit'].includes(name),
);

/** A GPX document around `body`. */
const gpx = (body: string) =>
    `<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">${body}</gpx>`;

describe('every fixture, as the manifest says it is', () => {
    it('has fixtures to check', () => {
        expect(trackFixtures.length).toBeGreaterThanOrEqual(10);
    });

    for (const [name, entry] of trackFixtures) {
        it(`${name}: points, distance, heights and duration`, async () => {
            const track = await fixtureTrack(name);
            const facts = entry.facts;

            expect(track.line).toBe('track');
            expect(track.pointCount).toBe(facts.pointCount);
            expect(track.starts).toHaveLength(facts.segmentCount);
            expect(track.totals!.distanceM).toBeCloseTo(facts.distanceM, -Math.log10(facts.distanceToleranceM) + 1);
            expect(Math.abs(track.totals!.distanceM - facts.distanceM)).toBeLessThanOrEqual(facts.distanceToleranceM);
            // The columns are as long as the points, and the last distance is the total.
            for (const column of [track.lon, track.lat, track.ele, track.distance]) {
                expect(column).toHaveLength(facts.pointCount);
            }
            expect(track.distance.at(-1)).toBeCloseTo(track.totals!.distanceM, 6);
            // A recording's heights are smoothed (R48): its highest is never above the file's own, and close under it.
            // A line without times is as the file says.
            if (!facts.hasHeights) expect(track.totals!.highestM).toBeNull();
            else if (!facts.hasTimes) expect(track.totals!.highestM).toBe(facts.maxEleM);
            else {
                expect(track.totals!.highestM).toBeLessThanOrEqual(facts.maxEleM);
                expect(track.totals!.highestM).toBeGreaterThan(facts.maxEleM - 2);
            }
            // The core names the highest point by its place in the columns: the file's height there is the highest
            // shown, give or take the smoothing, and a file without heights has none (null, not point 0).
            if (!facts.hasHeights) expect(track.highestPoint).toBeNull();
            else expect(Math.abs(track.ele[track.highestPoint!]! - track.totals!.highestM!)).toBeLessThan(2);
            // The manifest's duration is first to last point; the core's is the sum of the segments, so the
            // time between two segments (`gapS`) is not in it.
            if (facts.hasTimes) {
                expect(track.totals!.durationS).toBe(facts.durationS - (facts.gapS ?? 0));
                expect(track.totals!.elapsedS).toBe(facts.durationS);
            } else {
                expect(track.totals!.durationS).toBeNull();
                expect(track.totals!.elapsedS).toBeNull();
            }
        });
    }

    it('the meridian line: the core shaves a sharp peak with its five-point median (622.5 m up, not 640)', async () => {
        const { totals } = await fixtureTrack('meridian-line');

        // Where kart3d said 640 up and 150 down, the core says what TurLink's own rules ask for. The
        // numbers are exact because the fixture is synthetic; tests/core_vs_kart3d.test.mjs states the same.
        expect([totals!.ascentM, totals!.descentM, totals!.highestM, totals!.durationS]).toEqual([
            622.5, 132.5, 590, 8000,
        ]);
    });
});

describe('what the file cannot say is unknown, not zero', () => {
    it('has no height totals for a track without heights, and the column is all NaN', async () => {
        const track = await fixtureTrack('no-heights');

        expect([track.totals!.ascentM, track.totals!.descentM, track.totals!.highestM, track.totals!.lowestM]).toEqual([
            null,
            null,
            null,
            null,
        ]);
        expect(hasHeights(track)).toBe(false);
        expect(track.ele.every(Number.isNaN)).toBe(true);
        expect(track.totals!.durationS).toBeGreaterThan(0);
    });

    it('has no time, no moving time, no speed for a track without times', async () => {
        const track = await fixtureTrack('no-times');
        const { totals } = track;

        expect([totals!.durationS, totals!.movingTimeS, totals!.pauseTimeS, totals!.averageMovingSpeedMs]).toEqual([
            null,
            null,
            null,
            null,
        ]);
        expect(track.speed).toBeNull();
        expect(totals!.highestM).toBeGreaterThan(0);
    });

    it('has no duration for ONE timed point, where kart3d said zero', async () => {
        const track = await fixtureTrack('one-timed-point');

        expect(track.totals!.durationS).toBeNull();
        expect(track.totals!.movingTimeS).toBeNull();
        expect(track.totals!.averageMovingSpeedMs).toBeNull();
        expect(track.speed).toBeNull();
        expect(track.totals!.distanceM).toBeGreaterThan(100);
    });

    it('has the sensors only when the file has them, and NaN where the sensor gave nothing', async () => {
        const plain = await fixtureTrack('loop');
        expect([plain.hr, plain.cad, plain.atemp, plain.wtemp]).toEqual([null, null, null, null]);

        for (const name of ['sensors-v1', 'sensors-v2']) {
            const track = await fixtureTrack(name);
            const facts = manifest[name]!.facts;
            const known = [...track.hr!].filter((value) => !Number.isNaN(value));

            expect(Math.min(...known)).toBe(facts.hrMinBpm);
            expect(Math.max(...known)).toBe(facts.hrMaxBpm);
            // The five points the sensor missed are unknown, not 0 bpm.
            for (const index of facts.hrMissingIndices) expect(track.hr![index]).toBeNaN();
            expect(Math.max(...track.cad!)).toBe(facts.cadMax);
            expect(Math.min(...track.atemp!)).toBe(facts.atempMinC);
            expect(Math.max(...track.atemp!)).toBe(facts.atempMaxC);
            expect(track.wtemp).toBeNull();
        }
    });
});

describe('breaks, speed and pauses', () => {
    it('adds nothing for the gap between two segments', async () => {
        const track = await fixtureTrack('two-segments');
        const facts = manifest['two-segments']!.facts;

        expect(track.starts).toEqual([0, 150]);
        // The distance does not jump where the segment starts, though the points are 2.5 km apart.
        expect(track.distance[150]).toBe(track.distance[149]);
        expect(track.totals!.distanceM).toBeCloseTo(facts.distanceM, 0);
        // ...and nor does the time: the totals are sums of the segments, so the 40-minute gap is not in them.
        expect(track.totals!.durationS).toBe(facts.durationS - facts.gapS);
        // The duration the page shows is first to last, so the gap is in it: it took what the manifest says.
        expect(track.totals!.elapsedS).toBe(facts.durationS);
    });

    it('measures speed, moving time and a pause on the example trip', async () => {
        const track = await fixtureTrack('jotunheimen');
        const { totals } = track;

        expect(track.speed).not.toBeNull();
        expect(track.speed![0]).toBeNaN();
        expect(totals!.pauseTimeS!).toBeGreaterThanOrEqual(300);
        expect(totals!.movingTimeS! + totals!.pauseTimeS!).toBeLessThanOrEqual(totals!.durationS!);
        // 13 km in about 2 h 25 min of moving: a walking speed, between 1 and 2 m/s.
        expect(totals!.averageMovingSpeedMs!).toBeGreaterThan(1);
        expect(totals!.averageMovingSpeedMs!).toBeLessThan(2);
        // The one GPS spike (the manifest's) is smoothed out of the speed column (R48); it is still offered for removal.
        expect(Math.max(...[...track.speed!].filter((value) => !Number.isNaN(value)))).toBeLessThan(5);
    });
});

describe('what is not a track', () => {
    it('shows a planned route as the line, with distance and heights and no speed or time', async () => {
        const track = await fixtureTrack('route-only');
        const facts = manifest['route-only']!.facts;

        expect(track.line).toBe('route');
        expect(track.pointCount).toBe(facts.pointCount);
        expect(Math.abs(track.totals!.distanceM - facts.distanceM)).toBeLessThanOrEqual(facts.distanceToleranceM);
        expect(track.totals!.highestM).toBe(facts.maxEleM);
        expect([track.speed, track.totals!.durationS, track.totals!.averageMovingSpeedMs]).toEqual([null, null, null]);
        expect(track.routes).toEqual([]);
    });

    it('lays two planned routes end to end, and a route beside a track is a line of its own', async () => {
        const route = (lat: number) =>
            `<rte><name>R${lat}</name><rtept lat="${lat}" lon="8.8"/><rtept lat="${lat + 0.0009}" lon="8.8"/></rte>`;
        const two = await trackFromGpx(gpx(route(61.5) + route(61.6)));
        expect(two.starts).toEqual([0, 2]);
        expect(two.distance[3]).toBeCloseTo(200, 0);

        const beside = await trackFromGpx(
            gpx(
                `${route(61.5)}<trk><trkseg>
                <trkpt lat="61.7" lon="8.8"/><trkpt lat="61.7009" lon="8.8"/></trkseg></trk>`,
            ),
        );
        expect(beside.line).toBe('track');
        expect(beside.pointCount).toBe(2);
        expect(beside.routes).toHaveLength(1);
        expect(beside.routes[0]!.name).toBe('R61.5');
        expect([...beside.routes[0]!.lonlat]).toEqual([8.8, 61.5, 8.8, 61.5009]);
        expect(beside.routes[0]!.distanceM).toBeCloseTo(100, 0);
    });

    it('opens a file of waypoints only: no line, no totals, the places', async () => {
        const track = await trackFromGpx(
            gpx(`<wpt lat="61.5" lon="8.8"><ele>1200</ele><name>Hytta</name><desc>Open</desc></wpt>
                 <wpt lat="61.6" lon="8.9"/>`),
        );

        expect(track.line).toBe('none');
        expect(track.pointCount).toBe(0);
        expect(track.totals).toBeNull();
        expect(track.starts).toEqual([]);
        expect(track.waypoints).toEqual([
            { lon: 8.8, lat: 61.5, ele: 1200, name: 'Hytta', desc: 'Open', sym: null },
            { lon: 8.9, lat: 61.6, ele: null, name: null, desc: null, sym: null },
        ]);
    });

    it('opens the committed file of waypoints only, with the names the manifest has and one place unnamed', async () => {
        const track = await fixtureTrack('waypoints-only');
        const facts = manifest['waypoints-only']!.facts;

        expect(track.line).toBe('none');
        expect(track.waypoints.map((waypoint) => waypoint.name)).toEqual(facts.waypoints.map((w: any) => w.name));
        expect(track.waypoints.at(-1)!.name).toBeNull();
    });

    it('lists the waypoints of a track file with the names the manifest has', async () => {
        const track = await fixtureTrack('waypoints');

        expect(track.waypoints.map((waypoint) => waypoint.name)).toEqual(
            manifest.waypoints!.facts.waypoints.map((waypoint: { name: string }) => waypoint.name),
        );
    });
});

describe('what the core refuses, and how the page names it', () => {
    /** The problem each refused fixture must be reported as. */
    const refused: Record<string, string> = {
        empty: 'empty',
        malformed: 'invalid_xml',
        doctype: 'unsupported_doctype',
        'harmless-doctype': 'unsupported_doctype',
        'not-gpx': 'not_gpx',
        'invalid-coordinate': 'invalid_coordinate',
        'no-points': 'no_track',
        'utf-16': 'unsupported_encoding',
    };

    for (const [name, kind] of Object.entries(refused)) {
        it(`reports ${name} as ${kind}`, async () => {
            const result = await readFixture(name);

            expect(result.ok).toBe(false);
            if (!result.ok) expect(problemFor(result.code)).toBe(kind);
        });
    }

    it('covers every fixture the core must refuse, so a new one needs a message', () => {
        const refusedFixtures = Object.entries(manifest).filter(([, entry]) => entry.expect !== 'ok');
        expect(refusedFixtures.map(([name]) => name).sort()).toEqual(Object.keys(refused).sort());
    });

    it('refuses EVERY DOCTYPE, even one with no entity, which kart3d let through', async () => {
        const harmless =
            '<?xml version="1.0"?><!DOCTYPE gpx><gpx><trk><trkseg><trkpt lat="1" lon="1"/></trkseg></trk></gpx>';

        const result = await read(harmless);

        expect(result).toEqual({ ok: false, code: 'unsupported_doctype' });
        expect(problemFor('unsupported_doctype')).toBe('unsupported_doctype');
    });

    it('treats a file of only blanks as empty, and any other code it does not know as unreadable', async () => {
        expect(await read('  \n\t ')).toEqual({ ok: false, code: 'empty' });
        expect(problemFor('something_new')).toBe('unreadable');
    });

    it('reads a Latin-1 and a windows-1252 file with their letters, through the real module', async () => {
        const latin1 = await fixtureTrack('latin1');
        expect(latin1.title).toBe('Bj\u00f8rnstad rundt');
        expect(latin1.waypoints.map((waypoint) => waypoint.name)).toEqual([
            'Bj\u00f8rnstad gard',
            '\u00c6rfugl & \u00c5sen',
        ]);

        const cp1252 = await fixtureTrack('windows-1252');
        expect(cp1252.title).toBe('\u00abKr\u00f8kla\u00bb \u2013 5 \u20ac turen');
        expect(cp1252.waypoints.map((waypoint) => waypoint.name)).toEqual([
            'Rast \u201cved elva\u201d',
            'Stein\u2019s plass',
        ]);
    });

    it('says which encoding is the problem for a file in another one, and keeps invalid_xml for damaged UTF-8', async () => {
        expect(await readFixture('utf-16')).toEqual({ ok: false, code: 'unsupported_encoding' });
        expect(problemFor('unsupported_encoding')).toBe('unsupported_encoding');
        expect(await read(Buffer.from('<gpx><trk><name>\xc5</name></trk></gpx>', 'latin1'))).toEqual({
            ok: false,
            code: 'invalid_xml',
        });
    });

    it('reads a file with a byte order mark', async () => {
        const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(fixtureText('loop'))]);

        expect((await read(bytes)).ok).toBe(true);
    });
});

describe('the track is made for a transfer', () => {
    it('has nothing but typed arrays of their own, which a worker can transfer', async () => {
        const track = await fixtureTrack('sensors-v1');
        const buffers = transferables(track);

        // lon, lat, ele, smoothEle, distance, timeMs, speed, hr, cad, atemp
        expect(buffers).toHaveLength(10);
        for (const buffer of buffers) expect(buffer).toBeInstanceOf(ArrayBuffer);
        // Each column has a buffer of exactly its own: transferring one never takes another's.
        expect(new Set(buffers).size).toBe(buffers.length);
        expect(track.lon.buffer.byteLength).toBe(track.lon.byteLength);
        structuredClone(track, { transfer: buffers });
        expect(track.lon.byteLength).toBe(0);
    });
});

describe('when the core cannot run', () => {
    const bytes = () => bytesOf(fixtureText('loop'));

    it('says the core is unavailable when the module cannot be instantiated', async () => {
        const module = await WebAssembly.compile(UNLINKABLE_MODULE);

        expect(await readGpx(module, bytes())).toEqual({ ok: false, code: 'core_unavailable' });
    });

    it('says the core is unavailable, not crashed, for a module that lacks one of its exports', async () => {
        const module = await WebAssembly.compile(INCOMPLETE_MODULE);

        expect(await readGpx(module, bytes())).toEqual({ ok: false, code: 'core_unavailable' });
    });

    it('says the core stopped when it traps on a file, as a panic does', async () => {
        const module = await WebAssembly.compile(TRAPPING_MODULE);

        expect(await readGpx(module, bytes())).toEqual({ ok: false, code: 'core_crashed' });
        expect(problemFor('core_crashed')).toBe('core_crashed');
    });

    it('is not damaged for the next file: every file has an instance of its own', async () => {
        const trapping = await WebAssembly.compile(TRAPPING_MODULE);
        await readGpx(trapping, bytes());

        // The real module, after a crash elsewhere, still reads the next file.
        expect((await read(fixtureText('loop'))).ok).toBe(true);
    });

    it('loads the module from an address, and refuses a failed answer', async () => {
        const real = readFileSync('resources/wasm/turlink_core.wasm');
        const answers = vi.fn(async () => new Response(real, { headers: { 'Content-Type': 'text/plain' } }));

        // The server may not know `application/wasm`: compiled from bytes, it does not matter.
        const module = await loadCore('/core.wasm', answers as unknown as typeof fetch);
        expect(module).toBeInstanceOf(WebAssembly.Module);
        expect(answers).toHaveBeenCalledWith('/core.wasm');

        const missing = vi.fn(async () => new Response('no', { status: 404 }));
        await expect(loadCore('/core.wasm', missing as unknown as typeof fetch)).rejects.toThrow('404');
        const broken = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
        await expect(loadCore('/core.wasm', broken as unknown as typeof fetch)).rejects.toThrow();
    });

    it('rejects, rather than throwing something else, in a browser without WebAssembly', async () => {
        vi.stubGlobal('WebAssembly', undefined);
        try {
            await expect(loadCore('/core.wasm', vi.fn() as unknown as typeof fetch)).rejects.toThrow('WebAssembly');
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('editing the open file', () => {
    /** The file open with its session; a refusal fails the test. */
    async function opened(name = 'two-segments') {
        const { result, session } = await openGpx(core, bytesOf(fixtureText(name)));
        if (!result.ok || !session) throw new Error(`not opened: ${JSON.stringify(result)}`);
        return { track: result.track, session };
    }
    /** What an edit answered, which must be a trip. */
    const trip = (session: Session, command: Parameters<Session['edit']>[0]) => {
        const result = session.edit(command);
        if (!result.ok) throw new Error(`refused: ${result.code}`);
        return result.track;
    };

    it('opens a file untouched: it can be edited, nothing can be undone, and the original is its own totals', async () => {
        const { track } = await opened();

        expect(track.edit).toEqual({ editable: true, drawn: false, undo: 0, redo: 0, original: track.totals });
        expect(track.marks).toBeNull();
    });

    it('moves a point: a new trip with the point there, marked moved, and its time and height kept', async () => {
        const { track, session } = await opened();

        const moved = trip(session, { op: 'move', at: 5, lon: track.lon[5]! + 0.0005, lat: track.lat[5]! });

        expect(moved.lon[5]).toBeCloseTo(track.lon[5]! + 0.0005, 9);
        expect(moved.ele[5]).toBe(track.ele[5]);
        expect(moved.marks![5]).toBe(1);
        expect(moved.marks!.filter((mark) => mark !== 0)).toHaveLength(1);
        expect(moved.totals!.distanceM).not.toBe(track.totals!.distanceM);
        expect(moved.totals!.elapsedS).toBe(track.totals!.elapsedS);
        expect(moved.edit).toMatchObject({ undo: 1, redo: 0, original: track.totals });
        // The first answer's columns are copies of their own: the edit did not change them.
        expect(track.marks).toBeNull();
        session.close();
    });

    it('adds a point with no speed and a height worked out, and removes one', async () => {
        const { track, session } = await opened('sensors-v1');

        const added = trip(session, { op: 'insert', after: 10, lon: track.lon[10]!, lat: track.lat[10]! + 0.00001 });
        expect(added.pointCount).toBe(track.pointCount + 1);
        // Inserted (2) with its height computed (4).
        expect(added.marks![11]).toBe(6);
        expect(Number.isNaN(added.speed![11]!)).toBe(true);
        expect(Number.isNaN(added.hr![11]!)).toBe(true);
        expect(Number.isNaN(added.ele[11]!)).toBe(false);

        const removed = trip(session, { op: 'delete', at: 11 });
        expect(removed.pointCount).toBe(track.pointCount);
        expect(removed.totals).toEqual(track.totals);
        session.close();
    });

    it('trims the start and the end', async () => {
        const { track, session } = await opened('loop');

        const start = trip(session, { op: 'trimStart', at: 100 });
        expect(start.pointCount).toBe(track.pointCount - 100);
        expect(start.distance[0]).toBe(0);
        const end = trip(session, { op: 'trimEnd', at: 50 });
        expect(end.pointCount).toBe(51);
        expect(end.edit.undo).toBe(2);
        session.close();
    });

    it('keeps the break between segments, and a point added next to it does not join them', async () => {
        const { track, session } = await opened('two-segments');
        const second = track.starts[1]!;

        const moved = trip(session, {
            op: 'move',
            at: second,
            lon: track.lon[second]! + 0.001,
            lat: track.lat[second]!,
        });
        expect(moved.starts).toEqual(track.starts);
        const added = trip(session, {
            op: 'insert',
            after: second - 2,
            lon: track.lon[second - 2]!,
            lat: track.lat[second - 2]!,
        });
        expect(added.starts).toEqual([0, second + 1]);
        session.close();
    });

    it('undoes, redoes and goes back to the original, bit for bit', async () => {
        const { track, session } = await opened('sensors-v2');
        trip(session, { op: 'move', at: 3, lon: track.lon[3]! + 0.0002, lat: track.lat[3]! });
        trip(session, { op: 'delete', at: 40 });
        const last = trip(session, { op: 'trimEnd', at: 120 });

        const back = trip(session, { op: 'reset' });
        expect(back.edit).toMatchObject({ undo: 0, redo: 3 });
        for (const column of ['lon', 'lat', 'ele', 'distance', 'speed', 'hr'] as const) {
            expect(Array.from(back[column]!), column).toEqual(Array.from(track[column]!));
        }
        expect(back.totals).toEqual(track.totals);
        expect(back.marks).toBeNull();

        trip(session, { op: 'redo' });
        trip(session, { op: 'redo' });
        const again = trip(session, { op: 'redo' });
        expect(again.totals).toEqual(last.totals);
        expect(again.pointCount).toBe(last.pointCount);
        session.close();
    });

    it('joins a run of nudges of one point into one step, and a move of another point is a step of its own', async () => {
        const { track, session } = await opened();
        for (let i = 1; i <= 5; i++) {
            trip(session, { op: 'move', at: 7, lon: track.lon[7]! + i * 1e-5, lat: track.lat[7]!, nudge: true });
        }
        expect(
            trip(session, { op: 'move', at: 8, lon: track.lon[8]! + 1e-5, lat: track.lat[8]!, nudge: true }).edit.undo,
        ).toBe(2);
        session.close();
    });

    it('refuses what cannot be done, with a code, and leaves the trip as it was', async () => {
        const { track, session } = await opened();
        const last = track.pointCount - 1;
        const refusals = [
            [{ op: 'delete', at: 9999 }, 'no_such_point'],
            [{ op: 'move', at: 1, lon: Number.NaN, lat: 61 }, 'not_a_place'],
            [{ op: 'insert', after: last, lon: 8, lat: 61 }, 'no_leg_after'],
            [{ op: 'trimStart', at: 0 }, 'unchanged'],
            [{ op: 'undo' }, 'nothing_to_do'],
            [{ op: 'redo' }, 'nothing_to_do'],
            [{ op: 'reset' }, 'nothing_to_do'],
        ] as const;

        for (const [command, code] of refusals) {
            expect(session.edit(command as never), code).toEqual({ ok: false, code });
        }
        // Nothing was changed by any of them: one real edit is step one.
        expect(trip(session, { op: 'delete', at: 3 }).edit.undo).toBe(1);
        session.close();
    });

    describe('suggested fixes', () => {
        /** The spiked walk open; its suggestions come with the open and with every answer. */
        async function spiked() {
            const { result, session } = await openGpx(core, bytesOf(fixtureText('spikes-timed')));
            if (!result.ok || !session) throw new Error(`not opened: ${JSON.stringify(result)}`);
            return { result, session };
        }
        const answered = (session: Session, command: Parameters<Session['edit']>[0]) => {
            const result = session.edit(command);
            if (!result.ok) throw new Error(`refused: ${result.code}`);
            return result;
        };

        it('come with the open, with their effect, and a clean file has none', async () => {
            const { result } = await spiked();

            expect(result.ok && result.suggestions.map((s) => [s.first, s.count, s.basis])).toEqual([
                [100, 1, 'speed'],
                [230, 2, 'speed'],
                [330, 4, 'speed'],
            ]);
            expect(result.ok && result.suggestions[0]!.ascentChangeM).not.toBeUndefined();
            expect(result.ok && result.moreSuggestions).toBe(false);
            const clean = await opened('loop');
            expect(clean.session.edit({ op: 'delete', at: 3 })).toMatchObject({ ok: true, suggestions: [] });
        });

        it('accepts one by the point it starts at: one step, and the others stay', async () => {
            const { result, session } = await spiked();
            if (!result.ok) throw new Error('not opened');

            const after = answered(session, { op: 'accept', at: 230 });

            expect(after.track.pointCount).toBe(400 - 2);
            expect(after.track.edit.undo).toBe(1);
            expect(after.suggestions.map((s) => s.count)).toEqual([1, 4]);
            expect(after.track.totals!.distanceM).toBeCloseTo(
                result.track.totals!.distanceM + result.suggestions[1]!.distanceChangeM,
                6,
            );
        });

        it('accepts all of them as ONE step, and undo brings them all back and offers them again', async () => {
            const { session } = await spiked();

            const after = answered(session, { op: 'acceptAll' });
            expect(after.track.pointCount).toBe(400 - 7);
            expect(after.track.edit.undo).toBe(1);
            expect(after.suggestions).toEqual([]);

            const back = answered(session, { op: 'undo' });
            expect(back.track.pointCount).toBe(400);
            expect(back.suggestions).toHaveLength(3);
        });

        it('turns one down: not a step, gone from the answer, and the same points are not offered again by an undo', async () => {
            const { session } = await spiked();

            const rejected = answered(session, { op: 'reject', at: 100 });
            expect(rejected.suggestions.map((s) => s.first)).toEqual([230, 330]);
            expect(rejected.track.edit.undo).toBe(0);

            answered(session, { op: 'accept', at: 230 });
            const undone = answered(session, { op: 'undo' });
            expect(undone.suggestions.map((s) => s.first)).toEqual([230, 330]);
        });

        it('refuses a suggestion that is not there, or no longer, and removes nothing', async () => {
            const { session } = await spiked();

            expect(session.edit({ op: 'accept', at: 101 })).toEqual({ ok: false, code: 'no_such_suggestion' });
            expect(session.edit({ op: 'reject', at: 5 })).toEqual({ ok: false, code: 'no_such_suggestion' });
            expect(session.edit({ op: 'acceptAll' }).ok).toBe(true);
            expect(session.edit({ op: 'acceptAll' })).toEqual({ ok: false, code: 'unchanged' });
            expect(answered(session, { op: 'undo' }).track.pointCount).toBe(400);
        });
    });

    it('cannot edit a planned route or a file of waypoints, and says so', async () => {
        for (const name of ['route-only', 'waypoints-only']) {
            const { track, session } = await opened(name);
            expect(track.edit.editable, name).toBe(false);
            expect(session.edit({ op: 'delete', at: 0 }), name).toEqual({ ok: false, code: 'no_such_point' });
            session.close();
        }
    });

    it('is closed for good by close, and edits after it are refused without touching the module', async () => {
        const { session } = await opened();
        session.close();
        session.close();

        expect(session.edit({ op: 'undo' })).toEqual({ ok: false, code: 'no_file' });
    });

    it('keeps no session for a file it refused', async () => {
        const { result, session } = await openGpx(core, bytesOf('<gpx'));

        expect(result).toEqual({ ok: false, code: 'invalid_xml' });
        expect(session).toBeNull();
    });

    it('says the core stopped when it traps while editing, and refuses everything after', async () => {
        // The real module, except that its edit function traps as a panic does (`unreachable`).
        const real = await WebAssembly.instantiate(core, {});
        const trap = () => {
            throw new WebAssembly.RuntimeError('unreachable');
        };
        const instantiate = vi
            .spyOn(WebAssembly, 'instantiate')
            .mockResolvedValueOnce({ exports: { ...real.exports, tl_edit: trap } } as never);
        try {
            const { result, session } = await openGpx(core, bytesOf(fixtureText('loop')));
            expect(result.ok).toBe(true);

            expect(session!.edit({ op: 'delete', at: 3 })).toEqual({ ok: false, code: 'core_crashed' });
            expect(session!.edit({ op: 'undo' })).toEqual({ ok: false, code: 'no_file' });
        } finally {
            instantiate.mockRestore();
        }
    });
});

describe('bringing a trip back from its journal', () => {
    /** The journal of these commands, as the page writes it. */
    const journalOf = (commands: EditCommand[]) => Float64Array.from(commands.flatMap(journalEntry));
    const commands: EditCommand[] = [
        { op: 'move', at: 5, lon: 8.8001, lat: 61.5001 },
        { op: 'move', at: 5, lon: 8.80012, lat: 61.50012, nudge: true },
        { op: 'insert', after: 9, lon: 8.8003, lat: 61.5003 },
        { op: 'delete', at: 20 },
        { op: 'trimEnd', at: 300 },
        { op: 'undo' },
        { op: 'undo' },
        { op: 'redo' },
    ];

    /** The part of an answer that is the trip and its history, to compare. */
    const shown = (result: ParseResult) => {
        if (!result.ok) throw new Error(`no trip: ${result.code}`);
        const { track } = result;
        return {
            ...track,
            lon: [...track.lon],
            lat: [...track.lat],
            ele: [...track.ele],
            marks: track.marks ? [...track.marks] : null,
        };
    };

    it('is the trip the edits made, to the bit, with the history they left (undo and redo walk the same steps)', async () => {
        const live = await openGpx(core, bytesOf(fixtureText('loop')));
        let last: ParseResult = live.result;
        for (const command of commands) last = live.session!.edit(command) as ParseResult;
        const kept = await restoreGpx(core, bytesOf(fixtureText('loop')), journalOf(commands));

        expect(shown(kept.result)).toEqual(shown(last));
        // And they walk the same way back: every undo gives the same trip on both.
        for (let i = 0; i < 4; i++) {
            expect(shown(kept.session!.edit({ op: 'undo' }) as ParseResult)).toEqual(
                shown(live.session!.edit({ op: 'undo' }) as ParseResult),
            );
        }
    });

    it('is the file as it was opened when the journal is empty', async () => {
        const kept = await restoreGpx(core, bytesOf(fixtureText('loop')), new Float64Array(0));

        expect(shown(kept.result)).toEqual(shown((await openGpx(core, bytesOf(fixtureText('loop')))).result));
    });

    it('is refused, with a code, and no session left, for a journal that is not whole calls', async () => {
        const kept = await restoreGpx(core, bytesOf(fixtureText('loop')), new Float64Array(7));

        expect(kept.result).toEqual({ ok: false, code: 'bad_journal' });
        expect(kept.session).toBeNull();
    });

    it('is refused for a call the editor refuses (a point that is not there), and no session is left', async () => {
        const kept = await restoreGpx(core, bytesOf(fixtureText('loop')), journalOf([{ op: 'delete', at: 99_999 }]));

        expect(kept.result).toEqual({ ok: false, code: 'journal_refused' });
        expect(kept.session).toBeNull();
    });

    it('says what is wrong with a file that is not a trip, as opening it does', async () => {
        const kept = await restoreGpx(core, bytesOf('not gpx'), journalOf(commands));

        expect(kept.result).toEqual({ ok: false, code: 'invalid_xml' });
        expect(kept.session).toBeNull();
    });
});

describe('writing the trip as a GPX file', () => {
    const textOfBytes = (written: { ok: true; bytes: ArrayBuffer } | { ok: false; code: string }) => {
        if (!written.ok) throw new Error(`not written: ${written.code}`);
        return new TextDecoder().decode(written.bytes);
    };

    it('writes a file the core reads again as the same trip, marks and all', async () => {
        const { session } = await openGpx(core, bytesOf(fixtureText('loop')));
        session!.edit({ op: 'move', at: 5, lon: 8.8001, lat: 61.5001 });
        const edited = session!.edit({ op: 'insert', after: 9, lon: 8.8003, lat: 61.5003 }) as ParseResult;

        const text = textOfBytes(session!.exportGpx());
        const again = await readGpx(core, bytesOf(text));

        expect(text).toContain('<turlink:marks');
        expect(again.ok && edited.ok && [...again.track.marks!]).toEqual(edited.ok ? [...edited.track.marks!] : []);
        expect(again.ok && again.track.pointCount).toBe(edited.ok ? edited.track.pointCount : -1);
        expect(again.ok && again.track.totals).toEqual(edited.ok ? edited.track.totals : null);
    });

    it('can be asked twice, and gives the same file: the first bytes are not damaged by the second', async () => {
        const { session } = await openGpx(core, bytesOf(fixtureText('loop')));

        const first = textOfBytes(session!.exportGpx());
        const second = textOfBytes(session!.exportGpx());

        expect(second).toBe(first);
    });

    it('lets the module let its copy go once the bytes are copied out, so a big file is not held for the whole session', async () => {
        const real = await WebAssembly.instantiate(core, {});
        const exports = real.exports as unknown as Record<string, (...args: number[]) => number>;
        const release = vi.fn(() => exports.tl_release_output!());
        const instantiate = vi
            .spyOn(WebAssembly, 'instantiate')
            .mockResolvedValueOnce({ exports: { ...real.exports, tl_release_output: release } } as never);
        try {
            const { session } = await openGpx(core, bytesOf(fixtureText('loop')));

            const first = textOfBytes(session!.exportGpx());

            expect(release).toHaveBeenCalledTimes(1);
            // The module holds nothing now (null), and the bytes we have are a copy of our own.
            expect(exports.tl_output!()).toBe(0);
            expect(first.startsWith('<?xml')).toBe(true);
            // Asking again makes the file again: releasing is not closing.
            expect(textOfBytes(session!.exportGpx())).toBe(first);
            expect(release).toHaveBeenCalledTimes(2);
        } finally {
            instantiate.mockRestore();
        }
    });

    it('says no file when the session is closed, and when the module is gone', async () => {
        const { session } = await openGpx(core, bytesOf(fixtureText('loop')));
        session!.close();

        expect(session!.exportGpx()).toEqual({ ok: false, code: 'no_file' });
    });
});

describe('a call written for the journal', () => {
    it('is five numbers, op, place, longitude, latitude and height, with NaN for a height that is none', () => {
        expect(journalEntry({ op: 'append', at: 3, lon: 8.8, lat: 61.5, ele: 1234.5 })).toEqual([
            13, 3, 8.8, 61.5, 1234.5,
        ]);
        const none = journalEntry({ op: 'append', at: 0, lon: 8.8, lat: 61.5, ele: null });
        expect(none.slice(0, 4)).toEqual([13, 0, 8.8, 61.5]);
        expect(none[4]).toBeNaN();
        expect(journalEntry({ op: 'newSegment', at: 2, lon: 1, lat: 2, ele: 3 })).toEqual([14, 2, 1, 2, 3]);
        expect(journalEntry({ op: 'split', at: 5 })[0]).toBe(15);
        expect(journalEntry({ op: 'merge', at: 5 }).slice(0, 2)).toEqual([16, 5]);
    });

    it('keeps the old calls as they were, with no height: a move, a nudge, an insert, a delete and the rest', () => {
        const nan = (entry: number[]) => entry.map((n) => (Number.isNaN(n) ? 'none' : n));
        expect(nan(journalEntry({ op: 'move', at: 1, lon: 2, lat: 3 }))).toEqual([1, 1, 2, 3, 'none']);
        expect(nan(journalEntry({ op: 'move', at: 1, lon: 2, lat: 3, nudge: true }))).toEqual([2, 1, 2, 3, 'none']);
        expect(nan(journalEntry({ op: 'move', at: 1, lon: 2, lat: 3, ele: 900 }))).toEqual([1, 1, 2, 3, 900]);
        expect(nan(journalEntry({ op: 'move', at: 1, lon: 2, lat: 3, ele: null }))).toEqual([1, 1, 2, 3, 'none']);
        expect(nan(journalEntry({ op: 'insert', after: 4, lon: 5, lat: 6 }))).toEqual([3, 4, 5, 6, 'none']);
        expect(nan(journalEntry({ op: 'delete', at: 7 }))).toEqual([4, 7, 0, 0, 'none']);
        expect(nan(journalEntry({ op: 'undo' }))).toEqual([7, 0, 0, 0, 'none']);
    });

    it('never makes a height of something that is not one: Infinity is none too', () => {
        expect(journalEntry({ op: 'append', at: 0, lon: 1, lat: 2, ele: Infinity })[4]).toBeNaN();
    });
});

describe('drawing a route', () => {
    // The page's own blank document is the one the core opens as an empty, editable route.
    const blank = () => bytesOf(BLANK_GPX);
    /** The blank route open with its session. */
    async function drawing() {
        const { result, session } = await openGpx(core, blank());
        if (!result.ok || !session) throw new Error(`not opened: ${JSON.stringify(result)}`);
        return { track: result.track, session };
    }
    const trip = (session: Session, command: EditCommand) => {
        const result = session.edit(command);
        if (!result.ok) throw new Error(`refused: ${result.code}`);
        return result.track;
    };
    /** The same few places drawn east from a start in Jotunheimen, a few hundred metres apart. */
    const places = [0, 1, 2, 3].map((i) => ({ lon: 8.8 + i * 0.005, lat: 61.5 }));
    const heights = [1100, 1150, 1210, 1180];

    it('opens as an empty route with no point, which can be edited, with no original to compare with and nothing to undo', async () => {
        const { track } = await drawing();

        expect(track).toMatchObject({ line: 'track', pointCount: 0, totals: null, starts: [] });
        expect(track.edit).toEqual({ editable: true, drawn: true, undo: 0, redo: 0, original: null });
    });

    it('is exactly the bytes the core writes for a trip with nothing in it (so a copy of them stays in step)', async () => {
        const { session } = await drawing();
        const written = session.exportGpx();

        expect(written.ok && new TextDecoder().decode(written.bytes)).toBe(BLANK_GPX);
    });

    it('is not what any other document with no point is: a file with no point is still refused', async () => {
        const kept = await readGpx(core, bytesOf(gpx('')));

        expect(kept).toMatchObject({ ok: false, code: 'no_track' });
    });

    it('draws a point with the terrain height, marked as a computed height, and nothing else: no time, speed or pause', async () => {
        const { session } = await drawing();

        const one = trip(session, { op: 'append', at: 0, ...places[0]!, ele: heights[0]! });

        expect(one.pointCount).toBe(1);
        expect(one.ele[0]).toBe(heights[0]);
        expect([...one.marks!]).toEqual([4]);
        expect(one.edit).toMatchObject({ drawn: true, undo: 1, original: null });
        expect(one.speed).toBeNull();
        expect(one.totals).toMatchObject({ durationS: null, movingTimeS: null, pauseTimeS: null });
    });

    it('measures a drawn route: distance, ascent and the highest point, but no time, speed or pause (absent, never zero)', async () => {
        const { track, session } = await drawing();
        let drawn = track;
        for (const [i, place] of places.entries()) {
            drawn = trip(session, { op: 'append', at: i, ...place, ele: heights[i]! });
        }

        const totals = drawn.totals!;
        // Three legs of 0.005 degrees of longitude at 61.5 degrees north: about 265 m each.
        expect(totals.distanceM).toBeGreaterThan(780);
        expect(totals.distanceM).toBeLessThan(810);
        // The core smooths heights before it adds up a climb (the Rust tests pin the rule), so the climb is between nothing and the raw 110 m.
        expect(totals.ascentM).toBeGreaterThan(0);
        expect(totals.ascentM).toBeLessThanOrEqual(110);
        expect(totals.descentM).not.toBeNull();
        expect(totals.highestM).toBe(1210);
        expect(drawn.ele[drawn.highestPoint!]).toBe(1210);
        for (const absent of [totals.durationS, totals.elapsedS, totals.movingTimeS, totals.pauseTimeS]) {
            expect(absent).toBeNull();
        }
        expect(totals.averageMovingSpeedMs).toBeNull();
        expect(drawn.speed).toBeNull();
    });

    it('leaves a height unknown, not zero, where the terrain has none', async () => {
        const { session } = await drawing();

        trip(session, { op: 'append', at: 0, ...places[0]!, ele: null });
        const two = trip(session, { op: 'append', at: 1, ...places[1]!, ele: null });

        expect(hasHeights(two)).toBe(false);
        expect(Number.isNaN(two.ele[0]!)).toBe(true);
        expect(two.totals!.highestM).toBeNull();
        expect(two.highestPoint).toBeNull();
        // A point with no height has nothing marked, and a trip with no mark has no column of them.
        expect(two.marks).toBeNull();
    });

    it('takes one undo for each point drawn, and redo draws it again', async () => {
        const { session } = await drawing();
        for (const [i, place] of places.entries()) trip(session, { op: 'append', at: i, ...place, ele: heights[i]! });

        const back = trip(session, { op: 'undo' });
        expect(back.pointCount).toBe(3);
        expect(back.edit).toMatchObject({ undo: 3, redo: 1 });
        expect(trip(session, { op: 'redo' }).pointCount).toBe(4);
        for (let i = 0; i < 3; i++) trip(session, { op: 'undo' });
        expect(trip(session, { op: 'undo' }).pointCount).toBe(0);
        expect(session.edit({ op: 'undo' })).toEqual({ ok: false, code: 'nothing_to_do' });
    });

    it('splits a drawn route and merges it again, and a break stays until it is merged', async () => {
        const { session } = await drawing();
        for (const [i, place] of places.entries()) trip(session, { op: 'append', at: i, ...place, ele: heights[i]! });

        const split = trip(session, { op: 'split', at: 1 });
        expect(split.starts).toEqual([0, 2]);
        // Another point goes on the end of the last part; the break is still there.
        const more = trip(session, { op: 'append', at: 4, lon: 8.83, lat: 61.5, ele: 1190 });
        expect(more.starts).toEqual([0, 2]);
        const merged = trip(session, { op: 'merge', at: 1 });
        expect(merged.starts).toEqual([0]);
        expect(merged.pointCount).toBe(5);
    });

    it('refuses to draw a point mid-segment, and a merge with no break, each with its own code', async () => {
        const { session } = await drawing();
        for (const [i, place] of places.entries()) trip(session, { op: 'append', at: i, ...place, ele: null });

        expect(session.edit({ op: 'append', at: 2, lon: 8.9, lat: 61.5, ele: null })).toEqual({
            ok: false,
            code: 'not_at_segment_end',
        });
        expect(session.edit({ op: 'merge', at: 3 })).toEqual({ ok: false, code: 'no_break_after' });
    });

    it('starts a segment of its own where a break is wanted', async () => {
        const { session } = await drawing();
        trip(session, { op: 'append', at: 0, ...places[0]!, ele: 1000 });
        trip(session, { op: 'append', at: 1, ...places[1]!, ele: 1010 });

        const second = trip(session, { op: 'newSegment', at: 2, ...places[3]!, ele: 1020 });

        expect(second.starts).toEqual([0, 2]);
        expect(second.pointCount).toBe(3);
    });

    it('moves a drawn point and reads its height from the terrain at the new place, never a neighbour', async () => {
        const { session } = await drawing();
        for (const [i, place] of places.entries()) trip(session, { op: 'append', at: i, ...place, ele: heights[i]! });

        const moved = trip(session, { op: 'move', at: 1, lon: 8.806, lat: 61.5004, ele: 1333 });

        expect(moved.ele[1]).toBe(1333);
        expect(moved.marks![1]! & 4).toBe(4);
    });

    it('is brought back from its journal as the same trip, to the bit, undo history and all', async () => {
        const commands: EditCommand[] = [
            ...places.map((place, i): EditCommand => ({ op: 'append', at: i, ...place, ele: heights[i]! })),
            { op: 'split', at: 1 },
            { op: 'move', at: 3, lon: 8.8151, lat: 61.5002, ele: 1250 },
            { op: 'undo' },
            { op: 'merge', at: 1 },
        ];
        const live = await drawing();
        let last: ParseResult = { ok: true, track: live.track, suggestions: [], moreSuggestions: false };
        for (const command of commands) last = live.session.edit(command) as ParseResult;

        const kept = await restoreGpx(core, blank(), Float64Array.from(commands.flatMap(journalEntry)));

        const shown = (result: ParseResult) => {
            if (!result.ok) throw new Error(`no trip: ${result.code}`);
            const { track } = result;
            return {
                ...track,
                lon: [...track.lon],
                lat: [...track.lat],
                ele: [...track.ele],
                marks: [...track.marks!],
            };
        };
        expect(shown(kept.result)).toEqual(shown(last));
    });

    it('exports as a track without times whose computed heights are marked, and that opens again as the same route', async () => {
        const { session } = await drawing();
        for (const [i, place] of places.entries()) trip(session, { op: 'append', at: i, ...place, ele: heights[i]! });
        const written = session.exportGpx();
        if (!written.ok) throw new Error(written.code);
        const text = new TextDecoder().decode(written.bytes);

        expect(text).not.toContain('<time>');
        expect(text).toContain('<trkpt');
        expect(text).toContain('<turlink:marks');
        const again = await readGpx(core, bytesOf(text));
        expect(again.ok && [...again.track.marks!]).toEqual([4, 4, 4, 4]);
        expect(again.ok && [...again.track.ele]).toEqual(heights);
        expect(again.ok && again.track.edit.drawn).toBe(false);
    });
});
