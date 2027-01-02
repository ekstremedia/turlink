// All fixtures are synthetic. The public snapshot includes neither the original GPX nor recording metadata.
import { describe, expect, it, vi } from 'vite-plus/test';
import { clearForPublication } from '../../resources/js/route-photos/client';
import { creditFile, creditLine } from '../../resources/js/route-library/credit';
import { createRecordCore } from '../../resources/js/record/core';
import { isWalk, markWalk } from '../../resources/js/gpx/walk-mark';
import {
    checkZones,
    fromFile,
    fromWalk,
    initialCut,
    measure,
    planBytes,
    publicationLine,
    tooLong,
    type RouteData,
} from '../../resources/js/route-library/route';
import { core, trackFromGpx } from './support';

const zones = vi.hoisted(() => vi.fn());
vi.mock('../../resources/js/record/store', () => ({ idbStore: () => ({ zones }) }));
const engine = await createRecordCore(core);
const route: RouteData = {
    source: 'gpx',
    title: 'A & B <park>',
    description: '<trees> and water',
    segments: [
        [
            [10, 60, 0],
            [10.01, 60, 5],
            [10.02, 60, null],
        ],
        [
            [11, 61, 5],
            [11.02, 61, 7],
        ],
    ],
    places: [{ name: 'P & R', kind: 'parking', note: '<under> trees', lon: 10.01, lat: 60 }],
};

describe('private plans and published snapshots', () => {
    it('reopens the corrected line, holes and icon notes with the real GPX engine', async () => {
        const bytes = new Uint8Array(planBytes(route));
        const track = await trackFromGpx(bytes);
        expect(fromFile(track, 'fallback.gpx').route).toEqual(route);
        expect(new TextDecoder().decode(bytes)).not.toContain('<time>');
        expect(track.starts).toEqual([0, 3]);
    });
    it('puts a name that a file breaks over lines on one, and leaves the lines of a note alone', async () => {
        const broken = {
            ...route,
            title: 'Coast\n        walk',
            places: [{ ...route.places[0]!, name: 'By\tthe\r\nquay', note: 'Closed\nin winter' }],
        };
        const read = fromFile(await trackFromGpx(new Uint8Array(planBytes(broken))), 'fallback.gpx').route;
        expect(read.title).toBe('Coast walk');
        expect(read.places).toEqual([{ ...route.places[0]!, name: 'By the quay', note: 'Closed\nin winter' }]);
    });
    it('counts the letters of a place as the server does', () => {
        const place = { ...route.places[0]!, name: '🏔'.repeat(120), note: '🏔'.repeat(500) };
        expect(tooLong(place)).toBe(false);
        expect(tooLong({ ...place, name: place.name + 'a' })).toBe(true);
        expect(tooLong({ ...place, note: place.note + 'a' })).toBe(true);
        expect(tooLong({ ...place, name: null, note: null })).toBe(false);
    });
    it('keeps credit for a fork without copying the edit journal or creating a false trip reference', async () => {
        const track = await trackFromGpx(new Uint8Array(planBytes(route)));
        const credit = { id: 'public', revision: '3', author: 'Walker', title: 'Hill', licence: 'CC-BY-4.0' };
        const project = { id: 'mine', revision: 2, route: { ...route, source: 'copy' as const, credit } };
        expect(fromFile(track, 'ignored', project)).toEqual({
            plan: { plan_id: 'mine', plan_revision: 2 },
            route: project.route,
        });
    });
    it('escapes the complete credit chain on export without writing private ids or changing the line', async () => {
        const original = {
            id: '0044ca0d-afb1-4b76-8ca7-8a59f9a2a210',
            title: 'Rock & <stream>',
            author: null,
            revision: '4',
            licence: 'CC0',
        };
        const credit = {
            ...original,
            id: '83d9826e-66dd-437a-a27c-91420db6b18b',
            title: 'Hill',
            original,
            author: 'Walkers',
            licence: 'CC-BY-4.0',
        };
        const file = creditFile(planBytes(route), credit);
        expect(file).toContain(location.origin + '/kart?r=' + original.id);
        expect(file).toContain('Rock &amp; &lt;stream&gt;');
        expect(file).toContain('Hill · Walkers · CC-BY-4.0');
        expect(creditLine(credit)).toContain('CC0');
        expect(fromFile(await trackFromGpx(file), 'example').route).toEqual(route);
        expect(JSON.parse(creditFile('{"type":"FeatureCollection","features":[]}', credit))).toEqual({
            type: 'FeatureCollection',
            features: [],
            attribution: credit,
        });
    });
    it('only offers visible places, including explicit end exceptions, and never private or unknown ones', () => {
        const p = { uuid: 'place', lat: 60, lon: 10, name: null, kind: 'water', note: null, along_m: 500, edge_m: 400 };
        const saved = fromWalk(
            {
                name: 'Walk',
                gpx: false,
                pointCount: 4,
                places: [
                    p,
                    { ...p, only_for_me: true, show_near_ends: true },
                    { ...p, only_for_me: false, edge_m: 50 },
                    { ...p, name: 'Allowed', along_m: 50, only_for_me: false, edge_m: 50, show_near_ends: true },
                    { ...p, only_for_me: false },
                ],
                track: {
                    count: 4,
                    lon: [10, 11, 12, 13],
                    lat: [60, 60, 60, 60],
                    t: [10, 20, 30, 40],
                    ele: [1, 2, 3, null],
                    starts: [2],
                },
            },
            'walk',
            'revision',
            200,
        );
        expect(saved.route.places).toEqual([
            { name: 'Allowed', kind: 'water', note: null, lat: 60, lon: 10 },
            { name: null, kind: 'water', note: null, lat: 60, lon: 10 },
        ]);
        expect(saved.route.segments).toEqual([
            [
                [10, 60, 1],
                [11, 60, 2],
            ],
            [
                [12, 60, 3],
                [13, 60, null],
            ],
        ]);
        expect(saved.recording?.along).toEqual([50, 500]);
        expect(JSON.stringify(saved.route)).not.toMatch(/only_for_me|show_near_ends|uuid|along_m|times|edge_m/);
    });
    it('takes the day from the line itself and never from when the file was made', async () => {
        const file = (time: string) =>
            `<gpx version="1.1" creator="test"><metadata><time>2026-01-02T03:00:00Z</time></metadata><trk><trkseg>` +
            `<trkpt lat="60" lon="10"/><trkpt lat="60" lon="10.01">${time}</trkpt></trkseg></trk></gpx>`;
        const day = async (time: string) => fromFile(await trackFromGpx(file(time)), 'a.gpx').startedAtMs;
        expect(await day('')).toBeUndefined();
        expect(await day('<time>2025-06-20T22:30:00Z</time>')).toBe(Date.parse('2025-06-20T22:30:00Z'));
    });
    it('marks a recorded walk in its own bytes, which the reader of the file does not notice', async () => {
        const plain = new File([new Uint8Array(planBytes(route))], 'walk.gpx', { type: 'application/gpx+xml' });
        const marked = markWalk(plain);
        const bytes = await marked.arrayBuffer();
        expect([
            isWalk(bytes),
            isWalk(await plain.arrayBuffer()),
            isWalk(undefined),
            isWalk(new ArrayBuffer(3)),
        ]).toEqual([true, false, false, false]);
        expect([marked.name, marked.type]).toEqual([plain.name, plain.type]);
        expect(fromFile(await trackFromGpx(new Uint8Array(bytes)), 'walk.gpx').route).toEqual(route);
    });
    it('clips both ends of a recorded walk where possible and never leaves a zero-length preview', () => {
        const along = measure(
            Array.from({ length: 11 }, (_, i) => [10 + i * 0.001, 60, null]),
            engine.distance,
        );
        expect(initialCut(along)[0]).toBeGreaterThan(0);
        expect(initialCut(along)[1]).toBeLessThan(10);
        expect(initialCut(along, 0)).toEqual([0, 10]);
        expect(initialCut(new Float64Array([0, 1]))).toEqual([0, 1]);
    });
    it('distinguishes invalid local checks from a known overlap', async () => {
        const zone = { lat: 60, lon: 10.005, radius: 100, shift: { bearing: 0, fraction: 0.3 } };
        zones.mockResolvedValue([zone, { ...zone, radius: 0 }]);
        await expect(checkZones(route, engine)).rejects.toThrow();
        zones.mockResolvedValue([{ ...zone, lat: 91 }]);
        await expect(checkZones(route, engine)).rejects.toThrow();
        // A valid 1 km zone has a shifted cut radius over 1 km.
        zones.mockResolvedValue([{ ...zone, radius: 1000 }]);
        await expect(checkZones(route, engine)).resolves.toBe(false);
        zones.mockResolvedValue([zone]);
        for (const distance of [NaN, null, Infinity])
            await expect(checkZones(route, { ...engine, distanceToLine: () => distance })).rejects.toThrow();
    });
    it('rechecks the GPS of selected draft photos against new zones, even without a pin', async () => {
        const gps = { lat: 60, lon: 10.005 };
        const draft = { id: 'camera', method: null, lat: null, lon: null, gps };
        const placed = { id: 'pin', method: 'manual' as const, ...gps };
        const other = { id: 'safe', method: null, lat: null, lon: null };
        const photos = [draft, placed, other];
        zones.mockResolvedValue([]);
        expect(await clearForPublication(photos, ['camera'], engine.distance)).toBe(true);
        zones.mockResolvedValue([{ ...gps, radius: 100, shift: { bearing: 0, fraction: 0.3 } }]);
        for (const id of ['camera', 'pin', 'missing']) {
            expect(await clearForPublication(photos, [id, 'safe'], engine.distance)).toBe(false);
        }
        expect(await clearForPublication(photos, ['safe'], engine.distance)).toBe(true);
    });

    it('checks the gap itself for hidden zones when joining a copy', async () => {
        const split: RouteData = {
            ...route,
            places: [],
            segments: [
                [
                    [10, 60, 0],
                    [10.001, 60, 0],
                ],
                [
                    [10.009, 60, 0],
                    [10.01, 60, 0],
                ],
            ],
        };
        zones.mockResolvedValue([{ id: 4, lat: 60, lon: 10.005, radius: 100, shift: { bearing: 0, fraction: 0.3 } }]);
        expect(await checkZones(split, engine)).toBe(true);
        const joined = publicationLine(split.segments, engine.distance);
        expect(await checkZones({ ...split, segments: [joined.points] }, engine)).toBe(false);
    });
    it('tests the inside of a long leg, individual pins and missing storage before writing', async () => {
        const zone = { id: 4, lat: 60, lon: 10.005, radius: 100, shift: { bearing: 0, fraction: 0.3 } };
        zones.mockResolvedValue([zone]);
        expect(await checkZones(route, engine)).toBe(false);
        const remote = { ...route, segments: [route.segments[1]!] };
        expect(await checkZones(remote, engine)).toBe(true);
        zones.mockResolvedValue([{ ...zone, lon: 10.01 }]);
        expect(await checkZones(remote, engine)).toBe(false);
        zones.mockRejectedValue(new Error('offline'));
        await expect(checkZones(remote, engine)).rejects.toThrow('offline');
    });
});
