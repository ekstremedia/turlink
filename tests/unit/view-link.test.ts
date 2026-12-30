// The `/kart` URL fragment format: round trips, omitted defaults, zoom-based rounding, validation and legacy words.
import { describe, expect, it } from 'vite-plus/test';
import {
    MAX_PITCH,
    MAX_ZOOM,
    MIN_PITCH,
    MIN_ZOOM,
    VIEW_DEFAULTS,
    coordinatePrecision,
    decodeRouteId,
    encodeRouteId,
    readView,
    writeView,
    type MapViewLink,
} from '../../resources/js/map/view-link';
import examples from '../fixtures/map-links.json';

const ROUTE_UUID = '550e8400-e29b-41d4-a716-446655440000';
const WALK_CODE = 'AbCdEfGhIjKlMnOpQrStUv';

const baseView = (overrides: Partial<MapViewLink> = {}): MapViewLink => ({
    zoom: 14.2,
    lat: 61.5,
    lon: 8.8,
    bearing: 0,
    pitch: 0,
    mode: '2d',
    layer: 'outdoor',
    details: { ...VIEW_DEFAULTS.details },
    route: null,
    ...overrides,
});

describe('writeView and readView round trips', () => {
    it('writes a default view as zoom/lat/lng only and reads it back identically', () => {
        const view = baseView();
        const hash = writeView(view);
        expect(hash).toBe('#14.2/61.5/8.8');
        expect(readView(hash)).toEqual({ view, walk: null, find: false });
        // Also accepts fragments without the leading `#`.
        expect(readView(hash.slice(1))).toEqual({ view, walk: null, find: false });
    });

    it('writes rotation without tilt when flat, and omits rotation when north is up', () => {
        const rotated = baseView({ bearing: 30 });
        expect(writeView(rotated)).toBe('#14.2/61.5/8.8/30');
        expect(readView('#14.2/61.5/8.8/30').view).toEqual(rotated);

        const negative = baseView({ bearing: -45.5 });
        expect(writeView(negative)).toBe('#14.2/61.5/8.8/-45.5');
        expect(readView('#14.2/61.5/8.8/-45.5').view).toEqual(negative);

        // A flat map ignores any non-zero pitch input and leaves out the 5th number.
        expect(writeView(baseView({ mode: '2d', bearing: 0, pitch: 45 }))).toBe('#14.2/61.5/8.8');
        expect(writeView(baseView({ mode: '2d', bearing: 30, pitch: 45 }))).toBe('#14.2/61.5/8.8/30');
    });

    it('encodes 3D with a 5th number, including tilt 0 with bearing 0', () => {
        const flatIn3d = baseView({ mode: '3d', bearing: 0, pitch: 0 });
        expect(writeView(flatIn3d)).toBe('#14.2/61.5/8.8/0/0');
        expect(readView('#14.2/61.5/8.8/0/0').view).toEqual(flatIn3d);

        const tiltedNorth = baseView({ mode: '3d', bearing: 0, pitch: 45 });
        expect(writeView(tiltedNorth)).toBe('#14.2/61.5/8.8/0/45');
        expect(readView('#14.2/61.5/8.8/0/45').view).toEqual(tiltedNorth);

        const tiltedRotated = baseView({ mode: '3d', bearing: 30, pitch: 60 });
        expect(writeView(tiltedRotated)).toBe('#14.2/61.5/8.8/30/60');
        expect(readView('#14.2/61.5/8.8/30/60').view).toEqual(tiltedRotated);
    });

    it('round-trips satellite, every map detail toggle, and a public route UUID', () => {
        const code = encodeRouteId(ROUTE_UUID);
        expect(code).toMatch(/^[0-9A-Za-z]{22}$/);

        const full = baseView({
            mode: '3d',
            bearing: 30,
            pitch: 45,
            layer: 'satellite',
            details: { contours: false, huts: false, peaks: false },
            route: ROUTE_UUID,
        });
        const hash = writeView(full);
        expect(hash).toBe(`#14.2/61.5/8.8/30/45&satellite&-contours&-huts&-peaks&r=${code}`);
        expect(readView(hash)).toEqual({ view: full, walk: null, find: false });
    });

    it('omits defaults even when passed explicitly, and handles explicit default words on read', () => {
        expect(
            writeView({
                zoom: 12,
                lat: 60,
                lon: 10,
                bearing: 360,
                pitch: 0,
                mode: '2d',
                layer: 'outdoor',
                details: { contours: true, huts: true, peaks: true },
                route: null,
            }),
        ).toBe('#12/60/10');

        const parsed = readView('#12/60/10&satellite&outdoor&paths&-paths&-contours&contours&-huts&huts&-peaks&peaks');
        expect(parsed.view).toEqual(baseView({ zoom: 12, lat: 60, lon: 10 }));
    });
});

describe('rounding and formatting', () => {
    it('rounds coordinates to MapLibre half-pixel precision by zoom and drops trailing zeros', () => {
        expect(coordinatePrecision(0)).toBe(1);
        expect(coordinatePrecision(5)).toBe(2);
        expect(coordinatePrecision(10)).toBe(4);
        expect(coordinatePrecision(14.2)).toBe(5);
        expect(coordinatePrecision(18)).toBe(6);
        expect(coordinatePrecision(20)).toBe(7);

        expect(writeView({ zoom: 0, lat: 61.54321, lon: 8.87654 })).toBe('#0/61.5/8.9');
        expect(writeView({ zoom: 5, lat: 61.54321, lon: 8.87654 })).toBe('#5/61.54/8.88');
        expect(writeView({ zoom: 14.236, lat: 61.543219, lon: 8.876543 })).toBe('#14.24/61.54322/8.87654');
        // Trailing zeros dropped on zoom and coordinates.
        expect(writeView({ zoom: 14.2001, lat: 61.500001, lon: 8.000001 })).toBe('#14.2/61.5/8');
    });

    it('never emits -0 or scientific notation', () => {
        const hash = writeView({
            zoom: 20,
            lat: -0.00000001,
            lon: 0.0000001,
            bearing: -0.04,
            pitch: -0,
            mode: '3d',
        });
        expect(hash).toBe('#20/0/0.0000001/0/0');
        expect(hash).not.toContain('-0');
        expect(hash).not.toContain('e-');

        const { view } = readView('#10/-0/-0/-0/-0');
        expect(view).not.toBeNull();
        expect(Object.is(view!.lat, 0)).toBe(true);
        expect(Object.is(view!.lon, 0)).toBe(true);
        expect(Object.is(view!.bearing, 0)).toBe(true);
        expect(Object.is(view!.pitch, 0)).toBe(true);
    });

    it('rounds bearing to one decimal, normalises wrap-around, and rounds pitch to whole degrees', () => {
        expect(writeView(baseView({ bearing: 30.46 }))).toBe('#14.2/61.5/8.8/30.5');
        expect(writeView(baseView({ bearing: 359.96 }))).toBe('#14.2/61.5/8.8');
        expect(writeView(baseView({ bearing: -180 }))).toBe('#14.2/61.5/8.8/180');
        expect(writeView(baseView({ bearing: 270 }))).toBe('#14.2/61.5/8.8/-90');
        expect(writeView(baseView({ mode: '3d', pitch: 44.6 }))).toBe('#14.2/61.5/8.8/0/45');
    });
});

describe('route UUID base62 encoding', () => {
    it('encodes and decodes boundary UUIDs cleanly', () => {
        const zero = '00000000-0000-0000-0000-000000000000';
        const max = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
        expect(encodeRouteId(zero)).toBe('0000000000000000000000');
        expect(decodeRouteId('0000000000000000000000')).toBe(zero);

        const maxCode = encodeRouteId(max);
        expect(maxCode).toBe('7n42DGM5Tflk9n8mt7Fhc7');
        expect(decodeRouteId(maxCode!)).toBe(max);

        // Uppercase hex normalises to lowercase on decode.
        const upperCode = encodeRouteId(ROUTE_UUID.toUpperCase());
        expect(upperCode).toBe(encodeRouteId(ROUTE_UUID));
        expect(decodeRouteId(upperCode!)).toBe(ROUTE_UUID);
    });

    it('rejects malformed or overflowing (> 2^128 - 1) route ids', () => {
        expect(encodeRouteId('not-a-uuid')).toBeNull();
        expect(decodeRouteId('')).toBeNull();
        expect(decodeRouteId('short')).toBeNull();
        expect(decodeRouteId('00000000000000000000000')).toBeNull(); // 23 chars
        expect(decodeRouteId('000000000000000000000-')).toBeNull(); // invalid char
        // 2^128 (one past max UUID) and max 22-char base62 string.
        expect(decodeRouteId('7n42DGM5Tflk9n8mt7Fhc8')).toBeNull();
        expect(decodeRouteId('zzzzzzzzzzzzzzzzzzzzzz')).toBeNull();
    });

    it('keeps the view when r= is bad or too large, and omits invalid route on write', () => {
        expect(readView('#14.2/61.5/8.8&r=7n42DGM5Tflk9n8mt7Fhc8').view).toEqual(baseView({ route: null }));
        expect(readView('#14.2/61.5/8.8&r=bad').view).toEqual(baseView({ route: null }));
        expect(writeView(baseView({ route: 'not-a-uuid' }))).toBe('#14.2/61.5/8.8');
    });
});

describe('the addresses that the server writes in a mail', () => {
    // The camera of a small phone, less what the route's panel covers.
    const [width, height] = [300, 300];
    const across = (lon: number) => (lon + 180) / 360;
    const down = (lat: number) => (1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2;

    it.each(examples)('opens the route and shows all of it: $about', ({ route, bounds, link }) => {
        const address = new URL(link, 'https://example.test');
        expect(address.pathname + address.search).toBe('/kart');
        const { view } = readView(address.hash);
        expect(view).toMatchObject({ route, mode: '2d', layer: 'outdoor' });

        const world = 512 * 2 ** view!.zoom;
        const [west, south, east, north] = bounds as [number, number, number, number];
        for (const lon of [west, east])
            expect(Math.abs(across(lon) - across(view!.lon)) * world).toBeLessThan(width / 2);
        for (const lat of [south, north])
            expect(Math.abs(down(lat) - down(view!.lat)) * world).toBeLessThan(height / 2);
    });
});

describe('validation, unknown words, and broken input', () => {
    it('rejects latitude, longitude, zoom and tilt out of range', () => {
        expect(readView('#14/90.1/8.8').view).toBeNull();
        expect(readView('#14/-90.1/8.8').view).toBeNull();
        expect(readView('#14/61.5/180.1').view).toBeNull();
        expect(readView('#14/61.5/-180.1').view).toBeNull();
        expect(readView(`#${MIN_ZOOM - 0.1}/61.5/8.8`).view).toBeNull();
        expect(readView(`#${MAX_ZOOM + 0.1}/61.5/8.8`).view).toBeNull();
        expect(readView(`#14/61.5/8.8/0/${MIN_PITCH - 1}`).view).toBeNull();
        expect(readView(`#14/61.5/8.8/0/${MAX_PITCH + 1}`).view).toBeNull();

        // Boundary values themselves are valid.
        expect(readView(`#${MIN_ZOOM}/-90/-180/0/${MIN_PITCH}`).view).toEqual(
            baseView({ zoom: MIN_ZOOM, lat: -90, lon: -180, bearing: 0, pitch: MIN_PITCH, mode: '3d' }),
        );
        expect(readView(`#${MAX_ZOOM}/90/180/180/${MAX_PITCH}`).view).toEqual(
            baseView({ zoom: MAX_ZOOM, lat: 90, lon: 180, bearing: 180, pitch: MAX_PITCH, mode: '3d' }),
        );
    });

    it('ignores broken numbers, wrong segment counts, empty and garbage fragments', () => {
        for (const bad of [
            '',
            '#',
            '#garbage',
            '#14.2/61.5',
            '#14.2/61.5/8.8/0/0/0',
            '#NaN/61.5/8.8',
            '#14.2/abc/8.8',
            '#14.2//8.8',
            '#14.2/Infinity/8.8',
            '#0x10/61.5/8.8',
            '#1e1/61.5/8.8',
            '#14.2/61.5/8.8/0/NaN',
            '#14.2/61.5/999&10/60/10',
        ]) {
            expect(readView(bad), bad).toEqual({ view: null, walk: null, find: false });
        }
    });

    it('ignores old paths settings and unknown words while keeping the rest of the view', () => {
        const parsed = readView('#14.2/61.5/8.8&weather&satellite&-future&x=1/2&paths');
        expect(parsed).toEqual({
            view: baseView({ layer: 'satellite' }),
            walk: null,
            find: false,
        });
    });
});

describe('#walk= and #find words', () => {
    it('reads #walk= and #find alone', () => {
        expect(readView(`#walk=${WALK_CODE}`)).toEqual({ view: null, walk: WALK_CODE, find: false });
        expect(readView('#find')).toEqual({ view: null, walk: null, find: true });
        expect(readView('#walk=too-short')).toEqual({ view: null, walk: null, find: false });
        expect(readView(`#walk=${WALK_CODE}!`)).toEqual({ view: null, walk: null, find: false });
    });

    it('reads #walk= and #find beside a view, in either order, and even if the camera is broken', () => {
        expect(readView(`#14.2/61.5/8.8&satellite&walk=${WALK_CODE}&find`)).toEqual({
            view: baseView({ layer: 'satellite' }),
            walk: WALK_CODE,
            find: true,
        });
        expect(readView(`#find&walk=${WALK_CODE}&14.2/61.5/8.8`)).toEqual({
            view: baseView(),
            walk: WALK_CODE,
            find: true,
        });
        expect(readView(`#14.2/61.5/999&walk=${WALK_CODE}&find`)).toEqual({
            view: null,
            walk: WALK_CODE,
            find: true,
        });
    });
});
