// A trip the server holds, made into what the trip view opens: the answer of `GET /account/trips/{uuid}` or
// `GET /api/shared/{code}` read with care (a strange body is "no trip", never a throw), and the GPX document the core reads it
// from. The numbers on the page are the core's, as on `/rediger-kart`, so what must hold here is that the document says exactly the
// points, the heights, the times and the breaks the server sent, and nothing else.
import { describe, expect, it } from 'vite-plus/test';
import { gpxFromTrack, parseServerTrip, planFromWalk, type ServerTrack } from '../../resources/js/trips/server-trip';
import { trackFromGpx } from './support';

/** A track of five points on a line north of 60 N, one second apart, with a break before the fourth. */
const track: ServerTrack = {
    count: 5,
    t: [1766052000000, 1766052060000, 1766052120000, 1766052900000, 1766052960000],
    lat: [60.0, 60.001, 60.002, 60.01, 60.011],
    lon: [10.0, 10.0, 10.0, 10.0, 10.0],
    ele: [800, 805.5, null, 820, 821],
    starts: [3],
};

const body = (extra: Record<string, unknown> = {}) => ({
    trip: {
        uuid: 'abc',
        name: 'Storetoppen',
        gpx: true,
        owner: { name: 'Mari Berg' },
        cut: { empty: false },
        ...extra,
    },
    track,
});

describe('parseServerTrip', () => {
    it('reads the summary and the track', () => {
        const trip = parseServerTrip(body({ started_at_ms: 1766051990000 }));
        expect(trip).toMatchObject({ name: 'Storetoppen', gpx: true, track, startedAtMs: 1766051990000 });
        expect(parseServerTrip(body({ started_at_ms: 'invalid' }))?.startedAtMs).toBeUndefined();
    });

    it('takes the sharer, the cut and the GPX flag only where they are, and a missing name as no name', () => {
        const { trip: summary, track: columns } = body();
        const trip = parseServerTrip({ trip: { uuid: summary.uuid }, track: columns });
        expect(trip).toMatchObject({ name: null, gpx: false });
    });

    it('reads how many points the trip has from its totals, for the page to say when the track was thinned', () => {
        expect(parseServerTrip(body({ totals: { point_count: 52_000 } }))?.pointCount).toBe(52_000);
        // An answer with no totals (or a count that is not a number) says nothing of it: the page then says nothing either.
        expect(parseServerTrip(body())?.pointCount).toBeNull();
        expect(parseServerTrip(body({ totals: { point_count: 'many' } }))?.pointCount).toBeNull();
    });

    it.each([
        ['nothing', null],
        ['text', 'no'],
        ['no track', { trip: {} }],
        ['columns of different lengths', { trip: {}, track: { ...track, lat: [60] } }],
        ['a count that is not the columns', { trip: {}, track: { ...track, count: 9 } }],
        ['a latitude that is not a number', { trip: {}, track: { ...track, lat: [60, 60, 'x', 60, 60] } }],
        ['a time that is not a number', { trip: {}, track: { ...track, t: [1, 2, 3, 4, null] } }],
        ['a break that is not a place', { trip: {}, track: { ...track, starts: [3, 'x'] } }],
    ])('is no trip for %s', (_what, answer) => {
        expect(parseServerTrip(answer)).toBeNull();
    });

    it('keeps an unknown height as unknown, in a column that is too short too', () => {
        const trip = parseServerTrip({ trip: {}, track: { ...track, ele: [800, null] } });
        expect(trip?.track.ele).toEqual([800, null, null, null, null]);
    });

    it('reads a trip of no point as a track with none', () => {
        const trip = parseServerTrip({ trip: {}, track: { count: 0, t: [], lat: [], lon: [], ele: [], starts: [] } });
        expect(trip?.track.count).toBe(0);
    });
});

it('a planning copy keeps the line, breaks and height gaps without a recording clock', async () => {
    const read = await trackFromGpx(new Uint8Array(planFromWalk('Lake', track)));
    expect(read.starts).toEqual([0, 3]);
    expect(Array.from(read.lat)).toEqual(track.lat);
    expect(Array.from(read.ele)).toEqual([800, 805.5, Number.NaN, 820, 821]);
    expect(read.totals?.elapsedS).toBeNull();
    expect(read.waypoints).toEqual([]);
});

describe('gpxFromTrack', () => {
    it('is a document the core reads as the same trip: points, breaks, heights and times', async () => {
        const read = await trackFromGpx(new Uint8Array(gpxFromTrack('Storetoppen', track)));

        expect(read.line).toBe('track');
        expect(read.pointCount).toBe(5);
        expect(read.starts).toEqual([0, 3]);
        expect(Array.from(read.lat)).toEqual(track.lat);
        expect(Array.from(read.lon)).toEqual(track.lon);
        // The unknown height stays unknown: a number made up would be a lie on the graph.
        expect(Array.from(read.ele)).toEqual([800, 805.5, Number.NaN, 820, 821]);
        // Two segments, 0.002 and 0.001 degrees of latitude (222 and 111 m): the 889 m between them is not walked.
        expect(read.totals?.distanceM).toBeGreaterThan(330);
        expect(read.totals?.distanceM).toBeLessThan(337);
        expect(read.totals?.elapsedS).toBe(960);
        // The name the document carries is the trip's.
        expect(read.title).toBe('Storetoppen');
    });

    // The two pages of a server trip are not sent the texts of a drawn or planned route (`DRAWN_ROUTE_TEXTS` in
    // `src/http/handlers/trip_pages.rs`). The trip view shows those for a drawing (`edit.drawn`) and for a route line,
    // so this document must never open as either: if it can, the pages must be sent the texts again.
    it.each<[string, ServerTrack]>([
        ['a whole track', track],
        ['a single point', { count: 1, t: [track.t[0]!], lat: [60], lon: [10], ele: [800], starts: [] }],
        [
            'a track with no height and no time',
            { ...track, t: track.t.map(() => Number.NaN), ele: track.ele.map(() => null) },
        ],
    ])('is a recorded track and never a drawn or a planned route, for %s', async (_what, served) => {
        const bytes = new Uint8Array(gpxFromTrack('x', served));
        const read = await trackFromGpx(bytes);

        expect(new TextDecoder().decode(bytes)).not.toContain('<rte');
        expect(read.line).toBe('track');
        expect(read.routes).toEqual([]);
        expect(read.edit.drawn).toBe(false);
    });

    it('keeps the permitted waypoints as text even when their labels contain XML', async () => {
        const place = { uuid: 'synthetic', kind: 'parking', name: 'A & <B>', note: null, lat: 60, lon: 10, along_m: 0 };
        const read = await trackFromGpx(new Uint8Array(gpxFromTrack('Ridge', track, [place])));
        expect(read.waypoints).toHaveLength(1);
        expect(read.waypoints[0]?.name).toBe(place.name);
    });

    it('writes a name with markup in it as text, and never lets it out of its element', async () => {
        const name = 'A <b>&"quote"</b> trip';
        const text = new TextDecoder().decode(gpxFromTrack(name, track));

        expect(text).not.toContain('<b>');
        expect(text).toContain('A &lt;b&gt;&amp;&quot;quote&quot;&lt;/b&gt; trip');
        expect((await trackFromGpx(new Uint8Array(gpxFromTrack(name, track)))).title).toBe(name);
    });

    it('writes no time that is not a time and no height that is not a height', () => {
        const odd: ServerTrack = {
            ...track,
            t: [Number.NaN, ...track.t.slice(1)],
            ele: [Number.NaN, ...track.ele.slice(1)],
        };
        const text = new TextDecoder().decode(gpxFromTrack('x', odd));

        expect(text).not.toMatch(/NaN|Invalid/);
    });

    it('is a document of one segment for a track without breaks, and of none for a track without points', async () => {
        const whole = await trackFromGpx(new Uint8Array(gpxFromTrack('x', { ...track, starts: [] })));
        expect(whole.starts).toEqual([0]);

        const none = new TextDecoder().decode(
            gpxFromTrack('x', { count: 0, t: [], lat: [], lon: [], ele: [], starts: [] }),
        );
        expect(none).not.toContain('<trkpt');
    });

    it('does not start a segment at the first point twice, nor past the end', async () => {
        const read = await trackFromGpx(new Uint8Array(gpxFromTrack('x', { ...track, starts: [0, 3, 3, 9] })));
        expect(read.starts).toEqual([0, 3]);
    });
});
