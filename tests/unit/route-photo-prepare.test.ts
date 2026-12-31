// Synthetic EXIF packets through the real reader and positions through the compiled WebAssembly core.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { positioner, prepare, reportPhoto, type PhotoRoute } from '../../resources/js/route-photos/prepare';
import { metadata } from '../photo-metadata';
import { trackOf } from './support';

const zones = vi.hoisted(() => vi.fn());
vi.mock('../../resources/js/record/store', () => ({ idbStore: () => ({ zones }) }));

const time = Date.parse('2026-08-03T11:15:03Z');
const route: PhotoRoute = {
    lines: [
        [
            [10, 60],
            [10.01, 60],
            [10.02, 60],
        ],
    ],
    times: [time - 6000, time + 500, time + 7000],
};
const zone = { lat: 60, lon: 10.005, radius: 100, shift: { bearing: 0, fraction: 0.3 } };

function camera(gps = true, date?: string, offset?: string) {
    const tiff = metadata(gps, date, offset);
    const header = new Uint8Array([255, 216, 255, 225, 0, tiff.length + 8, 69, 120, 105, 102, 0, 0]);
    return new File([header, tiff, new Uint8Array([255, 217])], 'photo.jpg', { type: 'image/jpeg' });
}

const draw = vi.fn(),
    close = vi.fn();

beforeEach(() => {
    zones.mockResolvedValue([]);
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 4096, height: 2048, close }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        drawImage: draw,
        fillRect: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback, type) =>
        callback(new Blob(['new pixels'], { type })),
    );
    vi.stubGlobal('fetch', async () => new Response(readFileSync('resources/wasm/turlink_core.wasm')));
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('a photo and its spot on a route', () => {
    it('keeps the camera position local and encodes fresh pixels for a report', async () => {
        const photo = await reportPhoto(camera());
        expect(photo.gps).toMatchObject({ lat: 60.0005, lon: 10.005 });
        expect(photo.blob.size).toBe(10);
        expect(photo.blob.type).toBe('image/jpeg');
        expect(photo).not.toHaveProperty('taken_at_ms');
        await expect(reportPhoto(new File([], 'empty.jpg'))).rejects.toMatchObject({ reason: 'invalid' });
    });
    it('prefers original GPS to a conflicting camera time and keeps the measured altitude and unsnapped GPS apart', async () => {
        const file = camera();
        const photo = await prepare(file, route);
        expect(photo.gps).toEqual({ lat: 60.0005, lon: 10.005, altitude: -12.3 });
        expect(photo.taken_at_ms).toBe(Date.parse('2026-08-03T11:15:03Z'));
        expect(photo.place).toMatchObject({ lat: 60, lon: 10.005, method: 'gps' });
        expect(photo.place!.alongM).toBeCloseTo(photo.lengthM / 4);
        expect(photo.blob.type).toBe('image/jpeg');
        expect(photo.blob.size).toBe(10);
        expect(draw).toHaveBeenCalledWith(expect.anything(), 0, 0, 2048, 1024);
        expect(close).toHaveBeenCalled();
        expect(createImageBitmap).toHaveBeenCalledWith(file, { imageOrientation: 'from-image' });
    });

    it('uses the real GPX reading with its offset and ignores the file modification date', async () => {
        const track = await trackOf(
            [
                [
                    [10, 60, null],
                    [10.01, 60, null],
                    [10.02, 60, null],
                ],
            ],
            [[time - 6000, time + 500, time + 7000]],
        );
        const photo = await prepare(camera(false), { ...route, times: track.timeMs });
        expect(photo.gps).toBeNull();
        expect(photo.place).toMatchObject({ method: 'time', lon: 10.01, lat: 60 });
        expect((await prepare(camera(false, '2026:08:02 13:15:03'), route)).place).toBeNull();
        expect((await prepare(camera(false, '2026:08:03 13:15:03', '+99:00'), route)).place).toBeNull();
    });

    it('reads a WebP EXIF chunk after an odd-sized image chunk and rejects a truncated one', async () => {
        const tiff = metadata();
        const webp = new Uint8Array(30 + tiff.length);
        const text = new TextEncoder();
        webp.set(text.encode('RIFF'));
        webp[4] = webp.length - 8;
        webp.set(text.encode('WEBPVP8 '), 8);
        webp[16] = 1;
        webp.set(text.encode('EXIF'), 22);
        webp[26] = tiff.length;
        webp.set(tiff, 30);
        const file = new File([webp], 'trail.webp', { type: 'image/webp' });
        // jsdom does not implement Blob.arrayBuffer in every supported release.
        Object.defineProperty(file, 'arrayBuffer', { value: async () => webp.buffer });
        const photo = await prepare(file, route);
        expect(photo.gps).toEqual({ lat: 60.0005, lon: 10.005, altitude: -12.3 });
        webp[26] = 255;
        expect((await prepare(file, route)).gps).toBeNull();
    });

    it('does not guess across a gap, missing timestamp, untimed plan or long break', async () => {
        for (const input of [
            { lines: route.lines },
            { ...route, times: [time - 100, NaN, time + 100] },
            { ...route, times: [time - 60000, time + 60000, time + 70000] },
            {
                lines: [
                    [[10, 60]],
                    [
                        [10.01, 60],
                        [10.02, 60],
                    ],
                ],
                times: route.times,
            },
        ] satisfies PhotoRoute[])
            expect((await prepare(camera(false), input)).place).toBeNull();
    });

    it('uses the walker’s fixes only within a visible uninterrupted stretch near the followed route', async () => {
        const fixes = [
            { n: 0, t: time - 5000, lat: 60, lon: 10.002, hidden: false },
            { n: 1, t: time + 1000, lat: 60, lon: 10.004, hidden: false },
        ];
        const read = async (extra: object) =>
            (await prepare(camera(false), { ...route, getFixes: async () => [fixes[0]!, { ...fixes[1]!, ...extra }] }))
                .place;
        expect(await read({})).toMatchObject({ method: 'time', lon: 10.004, lat: 60 });
        for (const flag of [{ hidden: true }, { gap: true }, { uploadBreak: true }, { lat: 61 }])
            expect(await read(flag)).toBeNull();
    });

    it('allows up to ten seconds for a new live fix, and only reads a recording for time matching', async () => {
        const last = { n: 0, t: time - 10000, lat: 60, lon: 10.008, hidden: false };
        const getFixes = vi.fn(async () => [last]);
        await prepare(camera(), { ...route, getFixes });
        expect(getFixes).not.toHaveBeenCalled();
        const photo = await prepare(camera(false), { ...route, getFixes });
        expect(photo.place).toMatchObject({ method: 'time', lat: 60, lon: 10.008 });
        last.t--;
        expect((await prepare(camera(false), { ...route, getFixes })).place).toBeNull();
        expect(
            (await prepare(camera(false), { ...route, times: [time - 30000, time - 5000, time - 1000] })).place,
        ).toBeNull();
    });

    it('projects to the right side of a gap, leaves distant photos unplaced and respects both ends of a manual adjustment', async () => {
        const positions = await positioner({
            lines: [
                [
                    [10, 60],
                    [10.01, 60],
                ],
                [
                    [11, 61],
                    [11.02, 61],
                ],
            ],
        });
        expect(positions.nearest({ lat: 61, lon: 11 })).toMatchObject({ lat: 61, lon: 11 });
        expect(positions.nearest({ lat: 60.5, lon: 10.5 })).toBeNull();
        expect(positions.nearest({ lat: 60.001, lon: 10 })).toBeNull();
        expect(positions.at(-1)).toMatchObject({ method: 'manual', lat: 60, lon: 10 });
        expect(positions.at(positions.lengthM + 1)).toMatchObject({ method: 'manual', lat: 61, lon: 11.02 });
        expect(positions.at(NaN)).toBeNull();
        expect((await positioner({ lines: [] })).at(10)).toBeNull();
        const far = await prepare(camera(), {
            lines: [
                [
                    [11, 61],
                    [11.02, 61],
                ],
            ],
        });
        expect(far.place).toBeNull();
        expect(far.gps).toMatchObject({ lat: 60.0005, lon: 10.005 });
    });

    it('refuses hidden GPS even when the pin was removed or moved after a zone edit', async () => {
        const photo = await prepare(camera(), route);
        zones.mockResolvedValue([zone]);
        await expect(photo.check(null)).rejects.toMatchObject({ reason: 'zone' });
        await expect(photo.check(photo.at(0))).rejects.toMatchObject({ reason: 'zone' });
        await expect(prepare(camera(), route)).rejects.toMatchObject({ reason: 'zone' });
        const manual = await positioner(route);
        await expect(manual.check(manual.at(manual.lengthM / 4))).rejects.toMatchObject({ reason: 'zone' });
        await expect(manual.check(manual.at(0))).resolves.toBeUndefined();
    });

    it('measures a batch once while keeping the source and zone check separate for each file', async () => {
        const instance = vi.spyOn(WebAssembly, 'instantiate');
        const batch = { ...route };
        const first = await prepare(camera(), batch);
        const second = await prepare(camera(false), batch);
        expect(instance).toHaveBeenCalledTimes(1);
        zones.mockResolvedValue([zone]);
        await expect(first.check(null)).rejects.toMatchObject({ reason: 'zone' });
        await expect(second.check(null)).resolves.toBeUndefined();
    });

    it('fails closed when zones are unreadable, even without a position, and rejects invalid files', async () => {
        zones.mockResolvedValue([{ ...zone, radius: -1 }]);
        await expect(prepare(camera(false), { lines: [] })).rejects.toMatchObject({ reason: 'zone' });
        zones.mockRejectedValue(new Error());
        await expect(prepare(camera(), route)).rejects.toMatchObject({ reason: 'zone' });
        await expect(prepare(new File(['x'], 'x.svg', { type: 'image/svg+xml' }), route)).rejects.toMatchObject({
            reason: 'invalid',
        });
        await expect(prepare({ size: 25 * 1024 * 1024 + 1 } as File, route)).rejects.toMatchObject({ reason: 'size' });
    });
});
