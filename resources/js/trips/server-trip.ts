// A trip the server holds, made into what the trip view opens (`/turer/{uuid}` and `/t/{code}`).
//
// The two pages read one of two answers: `GET /account/trips/{uuid}` for the owner and `GET /api/shared/{code}` for a code
// (`docs/app-api.md`, "One trip and its track" and "By link or view code"), both with the track as flat arrays. The trip view
// (`components/TripView.vue`) shows what the viewer has open, and the viewer opens a GPX document that the WebAssembly core
// reads, so that every number on the page is the core's, here as on `/rediger-kart`. So the arrays become a GPX
// document, in the page, once. Nothing about it leaves the page: the document is made from the answer and handed to the
// parser in memory. (The GPX the person may download is the server's own file, `GET .../gpx`, which the share allows or
// refuses: never this document.)

import type { WalkPlace } from './story';

/** The flat arrays of an answer's track: one entry for each point, in the order of the trip. */
export interface ServerTrack {
    count: number;
    /** UTC milliseconds. */
    t: number[];
    lat: number[];
    lon: number[];
    /** Metres above sea level; `null` where the point has no height. */
    ele: Array<number | null>;
    /** The indices (never 0) of the points that start a new segment. */
    starts: number[];
}

/** What a page needs of an answer. */
export interface TripAnswer {
    /** Start of the recording, even if later fixes have been trimmed. */
    startedAtMs?: number;
    description?: string;
    places?: WalkPlace[];
    name: string | null;
    /** The share allows the GPX download (always `false` for the owner's own answer: the owner has the file anyway). */
    gpx: boolean;
    /**
     * How many points the trip has (its totals' `point_count`: the cut trip's, for a code), `null` when the answer does not say.
     * The track is thinned by the server above 20,000 points, so this can be more than `track.count`: the page says so then.
     */
    pointCount: number | null;
    track: ServerTrack;
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/**
 * The trip of an answer, or `null` when the body is not one: a proxy's page, an older server, a column that is not as long as
 * the others. A height column that is short or has holes is unknown there (never a made-up number).
 */
export function parseServerTrip(body: unknown): TripAnswer | null {
    const { trip, track, description, places } = (body ?? {}) as {
        description?: unknown;
        places?: WalkPlace[];
        trip?: { started_at_ms?: unknown; name?: unknown; gpx?: unknown; totals?: { point_count?: unknown } | null };
        track?: Record<string, unknown>;
    };
    if (!trip || typeof trip !== 'object' || !track || typeof track !== 'object') return null;
    const { count, t, lat, lon, ele, starts } = track;
    if (!isNumber(count) || !Array.isArray(t) || !Array.isArray(lat) || !Array.isArray(lon)) return null;
    if (t.length !== count || lat.length !== count || lon.length !== count) return null;
    if (!t.every(isNumber) || !lat.every(isNumber) || !lon.every(isNumber)) return null;
    if (starts !== undefined && (!Array.isArray(starts) || !starts.every(isNumber))) return null;

    return {
        ...(isNumber(trip.started_at_ms) ? { startedAtMs: trip.started_at_ms } : {}),
        name: typeof trip.name === 'string' && trip.name !== '' ? trip.name : null,
        ...(typeof description === 'string' && description ? { description } : {}),
        ...(Array.isArray(places)
            ? {
                  places: places.filter(
                      (p) =>
                          p &&
                          typeof p.uuid === 'string' &&
                          typeof p.kind === 'string' &&
                          isNumber(p.lat) &&
                          isNumber(p.lon) &&
                          isNumber(p.along_m),
                  ),
              }
            : {}),
        gpx: trip.gpx === true,
        pointCount: isNumber(trip.totals?.point_count) ? trip.totals.point_count : null,
        track: {
            count,
            t: t as number[],
            lat: lat as number[],
            lon: lon as number[],
            ele: lat.map((_, index) => (Array.isArray(ele) && isNumber(ele[index]) ? (ele[index] as number) : null)),
            starts: (starts as number[] | undefined) ?? [],
        },
    };
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

/** `text` as the content of an XML element (and a control character, which XML 1.0 cannot hold at all, left out). */
const escaped = (text: string) =>
    text
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
        .replace(/[&<>"']/g, (char) => ENTITIES[char]!);

/** A time as GPX writes it, or `null` for one that is not a time (a document with no `<time>` there is a valid one). */
function timeText(ms: number): string | null {
    const date = new Date(ms);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * The GPX 1.1 document of `track`: one `<trkseg>` for each segment, the heights and the times where the track has them. The
 * name is the trip's, as text. A document of no point is a document with no track points; the core refuses it, and the page
 * says so before it asks (`count` is 0).
 */
export function gpxFromTrack(name: string, track: ServerTrack, places: WalkPlace[] = []): ArrayBuffer {
    return documentBytes(name, track, places, true);
}

/** An independent plan keeps every segment and elevation. Places, sensor readings and recording times stay behind. */
export function planFromWalk(name: string, track: ServerTrack): ArrayBuffer {
    return documentBytes(name, track, [], false);
}

function documentBytes(name: string, track: ServerTrack, places: WalkPlace[], timed: boolean): ArrayBuffer {
    // The breaks as a set of valid, distinct places: a place at the start or past the end starts nothing.
    const breaks = new Set(track.starts.filter((index) => Number.isInteger(index) && index > 0 && index < track.count));
    const parts = [
        '<?xml version="1.0" encoding="UTF-8"?>\n',
        '<gpx version="1.1" creator="TurLink https://turlink.no" xmlns="http://www.topografix.com/GPX/1/1">\n',
        ...places.map(
            (p) =>
                `<wpt lat="${p.lat}" lon="${p.lon}">${p.name ? '<name>' + escaped(p.name) + '</name>' : ''}${p.note ? '<desc>' + escaped(p.note) + '</desc>' : ''}<sym>${escaped(p.kind)}</sym></wpt>`,
        ),
        `<trk><name>${escaped(name)}</name>`,
    ];
    for (let index = 0; index < track.count; index++) {
        if (index === 0) parts.push('<trkseg>');
        else if (breaks.has(index)) parts.push('</trkseg><trkseg>');
        const ele = track.ele[index];
        const time = timed ? timeText(track.t[index]!) : null;
        parts.push(
            `<trkpt lat="${track.lat[index]}" lon="${track.lon[index]}">`,
            ele !== null && ele !== undefined && Number.isFinite(ele) ? `<ele>${ele}</ele>` : '',
            time ? `<time>${time}</time>` : '',
            '</trkpt>',
        );
    }
    if (track.count > 0) parts.push('</trkseg>');
    parts.push('</trk>\n</gpx>\n');

    return new TextEncoder().encode(parts.join('')).buffer as ArrayBuffer;
}
