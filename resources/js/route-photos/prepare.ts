// Place photos on this device. The re-encoded pixels, original GPS and selected point are separate:
// an estimate from a walk or a pin moved by hand must never change what the camera recorded.
import type { RouteLines } from '../record/core';
import type { Fix, LatLon, Metres } from '../record/types';
import { checkedCut, insideCut } from '../record/zones';

/** Only the open recording or editor contributes times. A saved plan or public route has none. */
export interface PhotoRoute {
    lines: RouteLines;
    /** One UTC millisecond timestamp per point in line order. NaN for a missing reading. */
    times?: ArrayLike<number>;
    /** Read the live walk only if needed, after the camera or file picker has returned. */
    getFixes?: () => Promise<readonly Fix[]>;
}

/** Original EXIF GPS. The camera may also have measured metres above or below sea level. */
export interface PhotoGps extends LatLon {
    altitude?: number;
}

/** A spot on the displayed line. Only the coordinates and how they were chosen go to the server. */
export interface PhotoPlace extends LatLon {
    alongM: number;
    method: 'gps' | 'time' | 'manual';
}

/** A local refusal the gallery can explain without disclosing the file name or position. */
export class PhotoError extends Error {
    constructor(readonly reason: 'invalid' | 'size' | 'zone') {
        super(reason);
    }
}

interface RouteExports {
    memory: WebAssembly.Memory;
    tl_alloc(length: number): number;
    tl_distance(latA: number, lonA: number, latB: number, lonB: number): number;
    tl_follow_start(pointer: number, length: number, how: number): number;
    tl_follow_place(along: number, lat: number, lon: number): number;
}

const valid = ({ lat, lon }: LatLon) =>
    Number.isFinite(lat) && Math.abs(lat) <= 90 && Number.isFinite(lon) && Math.abs(lon) <= 180;

// All photos in this gallery share one measured line, even when they came from different files.
const measured = new WeakMap<PhotoRoute, { core: RouteExports; lengthM: number }>();

async function measure(route: PhotoRoute) {
    const kept = measured.get(route);
    if (kept) return kept;
    const [{ keptCore }, { coreUrl }, { packRoute }] = await Promise.all([
        import('../gpx/core'),
        import('../gpx/core-url'),
        import('../record/core'),
    ]);
    const core = (await WebAssembly.instantiate(await keptCore(coreUrl), {})).exports as unknown as RouteExports;
    const bytes = packRoute(route.lines);
    const pointer = core.tl_alloc(bytes.length) >>> 0;
    new Uint8Array(core.memory.buffer, pointer, bytes.length).set(bytes);
    const lengthM = core.tl_follow_start(pointer, bytes.length, 0);
    const answer = { core, lengthM };
    measured.set(route, answer);
    return answer;
}

/** A separate instance leaves the walker's route, goal and progress untouched. */
export async function positioner(route: PhotoRoute, source?: LatLon | null) {
    const { core, lengthM } = await measure(route);
    const distance: Metres = (a, b) => core.tl_distance(a.lat, a.lon, b.lat, b.lon);

    function spot(metres: number, point?: LatLon): PhotoPlace | null {
        const answer = core.tl_follow_place(metres, point?.lat ?? 0, point?.lon ?? 0) >>> 0;
        if (!answer) return null;
        const [alongM, lat, lon] = new Float64Array(core.memory.buffer, answer, 3);
        const place = { lat, lon, alongM };
        if (!valid(place) || !Number.isFinite(alongM) || (point && !(distance(point, place) <= 100))) return null;
        return { ...place, method: point ? 'gps' : 'manual' };
    }

    return {
        lengthM,
        at: (metres: number) => (Number.isFinite(metres) ? spot(metres) : null),
        nearest: (point: LatLon) => (valid(point) ? spot(NaN, point) : null),
        // Recheck the camera position too, even after the person moves or removes the pin.
        async check(place: PhotoPlace | null) {
            try {
                const { idbStore } = await import('../record/store');
                const zones = await (await idbStore()).zones();
                if (!zones.every(checkedCut)) throw new PhotoError('zone');
                for (const point of [source, place]) {
                    if (point && (!valid(point) || zones.some((zone) => insideCut(zone, point, distance))))
                        throw new PhotoError('zone');
                }
            } catch {
                throw new PhotoError('zone');
            }
        },
    };
}

interface Tags {
    latitude?: number;
    longitude?: number;
    GPSLatitudeRef?: string;
    GPSLongitudeRef?: string;
    GPSAltitudeRef?: Uint8Array;
    GPSAltitude?: number;
    DateTimeOriginal?: string;
    OffsetTimeOriginal?: string;
}

/** Reject invented hemispheres and unreadable coordinates. Altitude without a reference is uncertain. */
function location(tags: Tags): PhotoGps | null {
    const { latitude: lat, longitude: lon, GPSLatitudeRef: ns, GPSLongitudeRef: ew } = tags;
    if (
        typeof lat !== 'number' ||
        typeof lon !== 'number' ||
        !valid({ lat, lon }) ||
        (ns !== 'N' && ns !== 'S') ||
        (ew !== 'E' && ew !== 'W')
    )
        return null;
    const ref = tags.GPSAltitudeRef?.[0],
        altitude = tags.GPSAltitude;
    if (
        typeof altitude === 'number' &&
        altitude >= 0 &&
        altitude <= (ref === 1 ? 12_000 : 100_000) &&
        (ref === 0 || ref === 1)
    )
        return { lat, lon, altitude: ref === 1 ? -altitude : altitude };
    return { lat, lon };
}

// EXIF dates use the camera's wall clock. Respect its explicit offset. Without one, try the device's
// local time at that date. In either case only a close match in the actual recording can place a photo.
function takenAt({ DateTimeOriginal: text, OffsetTimeOriginal: offset }: Tags): number | null {
    if (typeof text !== 'string' || !/^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$/.test(text)) return null;
    if (offset !== undefined && (typeof offset !== 'string' || !/^[+-](?:0\d|1[0-4]):[0-5]\d$/.test(offset)))
        return null;
    const iso = text.slice(0, 10).replaceAll(':', '-') + 'T' + text.slice(11);
    const wall = new Date(iso + 'Z');
    if (!Number.isFinite(wall.getTime()) || wall.toISOString().slice(0, 19) !== iso) return null;
    const ms = Date.parse(iso + (offset ?? ''));
    return Number.isFinite(ms) ? ms : null;
}

// exifr can read TIFF directly. In a WebP file that payload is in an EXIF chunk, usually after the image.
async function webpExif(file: File) {
    const buffer = await file.arrayBuffer();
    const view = new DataView(buffer);
    if (buffer.byteLength < 12 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57454250) return null;
    for (let i = 12; i + 8 <= buffer.byteLength;) {
        const length = view.getUint32(i + 4, true);
        const start = i + 8;
        if (length > buffer.byteLength - start) break;
        if (view.getUint32(i) === 0x45584946 && length >= 8) {
            const prefix = view.getUint32(start) === 0x45786966 ? 6 : 0;
            return buffer.slice(start + prefix, start + length);
        }
        i = start + length + (length % 2);
    }
    return null;
}

async function metadata(file: File): Promise<Tags> {
    const { parse } = await import('exifr');
    try {
        const input = file.type === 'image/webp' ? await webpExif(file) : file;
        if (!input) return {};
        return (
            (await parse(input, {
                pick: [
                    'GPSLatitudeRef',
                    'GPSLatitude',
                    'GPSLongitudeRef',
                    'GPSLongitude',
                    'GPSAltitudeRef',
                    'GPSAltitude',
                    'DateTimeOriginal',
                    'OffsetTimeOriginal',
                ],
                reviveValues: false,
                translateValues: false,
            })) ?? {}
        );
    } catch {
        // The image may still decode. Its bytes and unreadable metadata never go on the wire.
        return {};
    }
}

type Timed = LatLon & { t: number };

// Use only the closest real fix, never a point in a break or a guess from a route's publication date.
async function recorded({ lines, times, getFixes }: PhotoRoute, taken: number | null): Promise<LatLon | null> {
    if (taken === null) return null;
    const match = (before: Timed | undefined, after: Timed): LatLon | null => {
        if (after.t === taken) return after;
        if (!before || !(before.t < taken && taken < after.t) || after.t - before.t > 60_000) return null;
        return taken - before.t <= after.t - taken ? before : after;
    };
    if (getFixes) {
        let prior: Timed | undefined;
        for (const fix of await getFixes()) {
            if (fix.hidden || fix.gap || fix.uploadBreak) prior = undefined;
            if (fix.hidden) continue;
            const place = match(prior, fix);
            if (place) return place;
            prior = fix;
        }
        // The shutter may precede the next GPS fix. Only a live walk gets this small allowance.
        if (prior && prior.t < taken && taken - prior.t <= 10_000) return prior;
    } else if (times && lines.reduce((n, line) => n + line.length, 0) === times.length) {
        let i = 0;
        for (const line of lines) {
            let prior: Timed | undefined;
            for (const [lon, lat] of line) {
                const point = { lat, lon, t: times[i++]! };
                const place = match(prior, point);
                if (place) return place;
                prior = point;
            }
        }
    }
    return null;
}

async function pixels(file: File) {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    try {
        if (bitmap.width * bitmap.height > 64_000_000) throw new PhotoError('size');
        const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const context = canvas.getContext('2d', { alpha: false });
        if (!context) throw new PhotoError('invalid');
        context.fillStyle = 'white';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        return await new Promise<Blob>((resolve, reject) =>
            canvas.toBlob(
                (blob) => (blob?.type === 'image/jpeg' ? resolve(blob) : reject(new PhotoError('invalid'))),
                'image/jpeg',
                0.92,
            ),
        );
    } finally {
        bitmap.close();
    }
}

/** Make an upright JPEG without the original metadata. Send verified camera GPS and capture time separately. */
export async function prepare(file: File, route: PhotoRoute) {
    validate(file);
    try {
        const tags = await metadata(file);
        const gps = location(tags);
        const taken = takenAt(tags);
        const taken_at_ms = taken !== null && taken >= -5364662400000 && taken <= Date.now() + 86400000 ? taken : null;
        const source = gps ?? (await recorded(route, taken_at_ms));
        const tools = await positioner(route, source);
        const spot = source && tools.nearest(source);
        const place: PhotoPlace | null = spot && { ...spot, method: gps ? 'gps' : 'time' };
        await tools.check(place);
        return { ...tools, place, gps, taken_at_ms, blob: await pixels(file) };
    } catch (error) {
        throw error instanceof PhotoError ? error : new PhotoError('invalid');
    }
}

function validate(file: File) {
    if (file.size > 25 * 1024 * 1024) throw new PhotoError('size');
    if (!file.size || !['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'].includes(file.type))
        throw new PhotoError('invalid');
}

/** Read the location only to refuse hidden shots. The JPEG is drawn from pixels alone. */
export async function reportPhoto(file: File) {
    validate(file);
    const gps = location(await metadata(file));
    return { gps, blob: await pixels(file) };
}
