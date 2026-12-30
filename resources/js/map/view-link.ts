// The URL fragment format for `/kart`: a pure parser and serializer with no Vue and no MapLibre imports.
//
// Examples:
//   #14.2/61.5/8.8
//   #14.2/61.5/8.8/30/45&satellite&-huts&r=<22 characters>
//
// Defaults belong to this format, never to the viewer's saved settings, so a link keeps its meaning even if an app
// default changes later. Unknown words are ignored so newer links still open in older clients. `#walk=<code>` and
// `#find` are read as words so they keep working both alone and beside a view.

/** Base layer names carried by the fragment format. */
export type ViewLayer = 'outdoor' | 'satellite';

/** Projection mode carried by the fragment format: a 5th camera number means 3D, even when tilt is `0`. */
export type ViewMode = '2d' | '3d';

/** Map detail toggles carried by the fragment format. */
export interface ViewDetails {
    contours: boolean;
    huts: boolean;
    peaks: boolean;
}

/** A parsed map view from a `/kart` fragment. */
export interface MapViewLink {
    zoom: number;
    lat: number;
    lon: number;
    bearing: number;
    pitch: number;
    mode: ViewMode;
    layer: ViewLayer;
    details: ViewDetails;
    /** Lowercase canonical UUID of the selected public route or outing, or `null` when none. */
    route: string | null;
}

/** Input accepted by `writeView`: camera coordinates are required, everything else falls back to `VIEW_DEFAULTS`. */
export interface ViewLinkInput {
    zoom: number;
    lat: number;
    lon: number;
    bearing?: number;
    pitch?: number;
    mode?: ViewMode;
    layer?: ViewLayer;
    details?: Partial<ViewDetails>;
    route?: string | null;
}

/** Everything `readView` extracts from a fragment. */
export interface ParsedFragment {
    /** Present when the fragment holds a valid camera; `null` when absent or broken. */
    view: MapViewLink | null;
    /** The 22-character share code from `walk=<code>`, or `null`. */
    walk: string | null;
    /** Whether `find` appeared as a word in the fragment. */
    find: boolean;
}

/**
 * Format defaults, independent of `DEFAULT_SETTINGS`.
 * What a link leaves out resolves to these values when opened.
 */
export const VIEW_DEFAULTS: Readonly<{
    layer: ViewLayer;
    mode: ViewMode;
    bearing: number;
    pitch: number;
    details: Readonly<ViewDetails>;
}> = {
    layer: 'outdoor',
    mode: '2d',
    bearing: 0,
    pitch: 0,
    details: {
        contours: true,
        huts: true,
        peaks: true,
    },
};

/** Valid zoom range: MapLibre's 0–22 (kart3d clamps to 20 when applying). */
export const MIN_ZOOM = 0;
export const MAX_ZOOM = 22;

/** Valid tilt range: flat (0) up to kart3d's `MAX_PITCH_3D` (85). */
export const MIN_PITCH = 0;
export const MAX_PITCH = 85;

/** Base62 alphabet in ASCII order (0–9, A–Z, a–z): 62^22 > 2^128, so every UUID fits in 22 characters. */
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE62_RADIX = 62n;
const ROUTE_CODE_LENGTH = 22;
const MAX_UUID = (1n << 128n) - 1n;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WALK_PATTERN = /^walk=([A-Za-z0-9]{22})$/;
// Rejects empty strings, hex, scientific notation, whitespace and trailing dots that JS `Number()` would accept.
const DECIMAL_PATTERN = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/;

/** Clamp `value` to `[min, max]`. */
function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

/** Normalise `-0` to `0`. */
function noNegativeZero(value: number): number {
    return value === 0 ? 0 : value;
}

/** Normalise a bearing in degrees into `(-180, 180]`, with `0` for north up. */
function normaliseBearing(bearing: number): number {
    let wrapped = ((bearing % 360) + 360) % 360;
    if (wrapped > 180) wrapped -= 360;
    return noNegativeZero(wrapped);
}

/** Round `value` to `decimals` fractional digits without `-0`. */
function roundTo(value: number, decimals: number): number {
    const factor = 10 ** decimals;
    return noNegativeZero(Math.round(value * factor) / factor);
}

/** Format a number rounded to `decimals` places, dropping trailing zeros and avoiding scientific notation. */
function formatDecimal(value: number, decimals: number): string {
    const rounded = roundTo(value, decimals);
    if (rounded === 0) return '0';
    // `toFixed` avoids JS switching tiny numbers like `1e-7` at high zoom into scientific notation.
    return decimals === 0 ? String(rounded) : rounded.toFixed(decimals).replace(/\.?0+$/, '');
}

/**
 * Decimal places for latitude and longitude at `zoom`, matching MapLibre's `Hash.getHashString` formula
 * (about half a pixel of a 512 px tile on a 360-degree Mercator world).
 */
export function coordinatePrecision(zoom: number): number {
    return Math.max(0, Math.ceil((zoom * Math.LN2 + Math.log(512 / 360 / 0.5)) / Math.LN10));
}

/**
 * Encode a canonical UUID (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`) as 22 base62 characters (`[0-9A-Za-z]`).
 * Returns `null` if `uuid` is not a valid UUID string.
 */
export function encodeRouteId(uuid: string): string | null {
    if (!UUID_PATTERN.test(uuid)) return null;
    let value = BigInt(`0x${uuid.replace(/-/g, '')}`);
    const chars = Array.from<string>({ length: ROUTE_CODE_LENGTH });
    for (let i = ROUTE_CODE_LENGTH - 1; i >= 0; i--) {
        chars[i] = BASE62[Number(value % BASE62_RADIX)]!;
        value /= BASE62_RADIX;
    }
    return chars.join('');
}

/**
 * Decode a 22-character base62 route code back into a lowercase canonical UUID.
 * Returns `null` if the code has the wrong length, an invalid character, or overflows 128 bits (`> 2^128 - 1`).
 */
export function decodeRouteId(code: string): string | null {
    if (code.length !== ROUTE_CODE_LENGTH) return null;
    let value = 0n;
    for (let i = 0; i < ROUTE_CODE_LENGTH; i++) {
        const digit = BASE62.indexOf(code[i]!);
        if (digit < 0) return null;
        value = value * BASE62_RADIX + BigInt(digit);
    }
    if (value > MAX_UUID) return null;
    const hex = value.toString(16).padStart(32, '0');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface ParsedCamera {
    zoom: number;
    lat: number;
    lon: number;
    bearing: number;
    pitch: number;
    mode: ViewMode;
}

/** Parse `zoom/lat/lon[/bearing[/pitch]]`, returning `null` if any segment is malformed or out of range. */
function parseCamera(segment: string): ParsedCamera | null {
    const parts = segment.split('/');
    if (parts.length < 3 || parts.length > 5) return null;

    const nums: number[] = [];
    for (const part of parts) {
        if (!DECIMAL_PATTERN.test(part)) return null;
        const n = Number(part);
        if (!Number.isFinite(n)) return null;
        nums.push(n);
    }

    const [zoom, lat, lon] = nums as [number, number, number];
    if (zoom < MIN_ZOOM || zoom > MAX_ZOOM) return null;
    if (lat < -90 || lat > 90) return null;
    if (lon < -180 || lon > 180) return null;

    const bearing = nums.length >= 4 ? normaliseBearing(nums[3]!) : VIEW_DEFAULTS.bearing;
    const hasPitch = nums.length === 5;
    const pitch = hasPitch ? noNegativeZero(nums[4]!) : VIEW_DEFAULTS.pitch;
    if (hasPitch && (pitch < MIN_PITCH || pitch > MAX_PITCH)) return null;

    return {
        zoom: noNegativeZero(zoom),
        lat: noNegativeZero(lat),
        lon: noNegativeZero(lon),
        bearing,
        pitch,
        mode: hasPitch ? '3d' : '2d',
    };
}

/**
 * Parse a `/kart` URL fragment (with or without a leading `#`).
 *
 * Returns `view: null` when no valid camera is present, while still extracting `walk` and `find` words if present.
 * Unknown words and invalid `r=` route codes are ignored rather than failing the rest of the view.
 */
export function readView(fragment: string): ParsedFragment {
    const raw = fragment.startsWith('#') ? fragment.slice(1) : fragment;
    if (!raw) return { view: null, walk: null, find: false };

    let camera: ParsedCamera | null = null;
    let cameraSeen = false;
    let layer: ViewLayer = VIEW_DEFAULTS.layer;
    const details: ViewDetails = { ...VIEW_DEFAULTS.details };
    let route: string | null = null;
    let walk: string | null = null;
    let find = false;

    for (const word of raw.split('&')) {
        if (!word) continue;

        if (word === 'find') {
            find = true;
            continue;
        }

        const walkMatch = WALK_PATTERN.exec(word);
        if (walkMatch) {
            walk = walkMatch[1]!;
            continue;
        }

        if (word.startsWith('r=')) {
            route = decodeRouteId(word.slice(2));
            continue;
        }

        // Key=value words are never cameras, even if a future value contains `/`.
        if (!word.includes('=') && word.includes('/')) {
            if (!cameraSeen) {
                cameraSeen = true;
                camera = parseCamera(word);
            }
            continue;
        }

        switch (word) {
            case 'satellite':
                layer = 'satellite';
                break;
            case 'outdoor':
                layer = 'outdoor';
                break;
            case 'contours':
                details.contours = true;
                break;
            case '-contours':
                details.contours = false;
                break;
            case 'huts':
                details.huts = true;
                break;
            case '-huts':
                details.huts = false;
                break;
            case 'peaks':
                details.peaks = true;
                break;
            case '-peaks':
                details.peaks = false;
                break;
            default:
                // Unknown words are ignored so newer links still open.
                break;
        }
    }

    if (!camera) return { view: null, walk, find };

    return {
        view: {
            ...camera,
            layer,
            details,
            route,
        },
        walk,
        find,
    };
}

/**
 * Serialise a map view into a short `#...` fragment, leaving out every field that matches `VIEW_DEFAULTS`.
 *
 * Zoom is rounded to 2 decimals, coordinates to MapLibre's half-pixel precision at that zoom, bearing to 1 decimal,
 * and tilt to whole degrees, with trailing zeros dropped and no `-0`.
 */
export function writeView(input: ViewLinkInput): string {
    const zoom = roundTo(clamp(input.zoom, MIN_ZOOM, MAX_ZOOM), 2);
    const precision = coordinatePrecision(zoom);
    const lat = clamp(input.lat, -90, 90);
    const lon = clamp(input.lon, -180, 180);
    const mode: ViewMode = input.mode ?? VIEW_DEFAULTS.mode;
    const bearing = normaliseBearing(roundTo(input.bearing ?? VIEW_DEFAULTS.bearing, 1));
    const pitch = roundTo(clamp(input.pitch ?? VIEW_DEFAULTS.pitch, MIN_PITCH, MAX_PITCH), 0);

    let camera = `${formatDecimal(zoom, 2)}/${formatDecimal(lat, precision)}/${formatDecimal(lon, precision)}`;
    if (mode === '3d') {
        camera += `/${formatDecimal(bearing, 1)}/${formatDecimal(pitch, 0)}`;
    } else if (bearing !== 0) {
        camera += `/${formatDecimal(bearing, 1)}`;
    }

    const parts = [camera];
    const layer = input.layer ?? VIEW_DEFAULTS.layer;
    if (layer === 'satellite') parts.push('satellite');

    const details: ViewDetails = { ...VIEW_DEFAULTS.details, ...input.details };
    if (!details.contours) parts.push('-contours');
    if (!details.huts) parts.push('-huts');
    if (!details.peaks) parts.push('-peaks');

    if (input.route) {
        const code = encodeRouteId(input.route);
        if (code) parts.push(`r=${code}`);
    }

    return `#${parts.join('&')}`;
}
