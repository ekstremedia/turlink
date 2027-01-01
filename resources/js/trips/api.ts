// What the map page asks the server about trips it did not record on this device, and how it reads the answers
// (`docs/app-api.md`, "Old trips on the map" and "One trip and its track"). The requests are made by `record/api.ts` over
// `/account` (the very handlers of `/api` behind the site's session); this file is the shapes: the ghost lines of a view, the
// heat trails of a view, one trip's summary and track. Each parser takes what a refusing or older server might send and answers
// only what it is sure of, so a strange body is "nothing" and never a throw in the middle of a redraw.
import { selection, type Selection } from '../mark/replay';
import type { Reply } from '../record/sync';

/** A line, or several, as the map holds them: segments of `[lon, lat]`, the order a GeoJSON line has. */
export type Lines = Array<Array<[number, number]>>;

/** What the page asks of the server. Every call answers a `Reply` and never throws (`record/api.ts`). */
export interface BrowseApi {
    /** `GET trips/lines?bbox=`: the ghost lines of the account's own finished trips that cross the box, newest first. */
    lines(query: { bbox: string; limit?: number }): Promise<Reply>;
    /** `GET trips/heat?lines=1&bbox=&z=&friends=`: the heat trails of a view. `422 bbox` for a view of more than 64 tiles a side. */
    heat(query: { bbox: string; z: number; friends: boolean }): Promise<Reply>;
    /** `GET trips/{uuid}?max_points=`: the summary and the thinned track of one trip. */
    trip(uuid: string, maxPoints?: number, stale?: AbortSignal): Promise<Reply>;
    /**
     * `GET /api/shared/{code}?max_points=`: the cut trip a share code reads, for "Walk the same trip". No account is asked for.
     */
    shared(code: string, maxPoints: number): Promise<Reply>;
    /** `PATCH trips/{uuid}` with a name only: a rename, which the server never replaces. */
    rename(uuid: string, name: string): Promise<Reply>;
}

/** What the page asks about the trips friends shared with this account. Each call answers a `Reply` and never throws. */
export interface SharedApi {
    /**
     * `GET trips/shared`: what friends shared, unseen first and then newest share first, each with the sharer's name;
     * the numbers in it are the cut's.
     */
    sharedTrips(): Promise<Reply>;
    /**
     * `POST trips/shared/seen`: the list was looked at, so what was shared until now is no longer
     * new and the menu's badge clears.
     */
    markSharedSeen(through?: number): Promise<Reply>;
}

/**
 * A trip a friend shared, as the finder lists it: the cut's numbers, the sharer, and whether it is
 * new since the list was last seen.
 */
export interface SharedListed {
    uuid: string;
    name: string | null;
    /** An empty cut has no visible start, date or length. */
    startedAtMs: number | null;
    utcOffsetS: number;
    distanceM: number | null;
    /** The sharer's name (a friend sees the username too, which the row does not need). */
    owner: string;
    isNew: boolean;
    /** The cut route in a few points, for the row's small drawing alone: it is too coarse to be a line on the map. */
    picture: Lines | null;
    /** Only in the local preview build, the viewer's observed rights for this row. */
    preview?: Selection;
}

/** The trips of a `GET trips/shared` answer (the first page): one that cannot be used is left out. */
export function parseSharedListed(body: unknown): SharedListed[] {
    const trips = (body as { trips?: unknown } | null)?.trips;
    if (!Array.isArray(trips)) return [];
    const listed: SharedListed[] = [];
    for (const trip of trips as Array<
        Record<string, unknown> & { totals?: Record<string, unknown>; owner?: Record<string, unknown> }
    >) {
        const empty = (trip?.cut as { empty?: boolean } | undefined)?.empty === true;
        const start = !empty && isNumber(trip?.started_at_ms) ? trip.started_at_ms : null;
        if (typeof trip?.uuid !== 'string' || (!empty && start === null) || typeof trip.owner?.name !== 'string')
            continue;
        listed.push({
            uuid: trip.uuid,
            name: typeof trip.name === 'string' ? trip.name : null,
            startedAtMs: start,
            utcOffsetS: isNumber(trip.utc_offset_s) ? trip.utc_offset_s : 0,
            distanceM: !empty && isNumber(trip.totals?.distance_m) ? trip.totals.distance_m : null,
            owner: trip.owner.name,
            isNew: trip.new === true,
            picture: empty ? null : linesOf(trip.drawing),
        });
        if (import.meta.env.MODE === 'mark-map') listed[listed.length - 1].preview = selection(trip);
    }
    return listed;
}

/** A trip's footprints marker at its start (R41): its name is the marker's accessible name. */
export interface TripMarker {
    uuid: string;
    name: string;
    lon: number;
    lat: number;
}

/** A finished trip's line on the map, from `GET trips/lines`. */
export interface Ghost {
    uuid: string;
    /** Only a friend's cut on the heatmap. No owner details are needed for the card. */
    shared?: boolean;
    name: string | null;
    startedAtMs: number;
    distanceM: number | null;
    lines: Lines;
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isPlace = (value: unknown): value is [number, number] =>
    Array.isArray(value) && isNumber(value[0]) && isNumber(value[1]);

/** The coordinates of a `MultiLineString` as lines of places: parts of fewer than two are left out, `null` when none is left. */
function linesOf(coordinates: unknown): Lines | null {
    if (!Array.isArray(coordinates)) return null;
    const lines = coordinates
        .map((line: unknown) =>
            Array.isArray(line) ? line.filter(isPlace).map(([lon, lat]) => [lon, lat] as [number, number]) : [],
        )
        .filter((line) => line.length > 1);
    return lines.length === 0 ? null : lines;
}

/** The ghosts of a `lines` answer: a `FeatureCollection` of `MultiLineString`s. A feature that is not one is left out. */
export function parseGhosts(body: unknown): Ghost[] {
    const features = (body as { features?: unknown } | null)?.features;
    if (!Array.isArray(features)) return [];
    const ghosts: Ghost[] = [];
    for (const feature of features) {
        const { properties, geometry } = (feature ?? {}) as {
            properties?: Record<string, unknown>;
            geometry?: { type?: string; coordinates?: unknown };
        };
        if (typeof properties?.uuid !== 'string' || geometry?.type !== 'MultiLineString') continue;
        const lines = linesOf(geometry.coordinates);
        if (lines === null) continue;
        ghosts.push({
            uuid: properties.uuid,
            name: typeof properties.name === 'string' ? properties.name : null,
            startedAtMs: isNumber(properties.started_at_ms) ? properties.started_at_ms : 0,
            distanceM: isNumber(properties.distance_m) ? properties.distance_m : null,
            lines,
        });
    }
    return ghosts;
}

/** A geometry shared by one or more walks, separated wherever the colour changes or a segment ends. */
export interface HeatTrail {
    walks: Ghost[];
    parts: Array<{ n: number; line: Lines[number] }>;
}

/** Reject an incomplete answer as a whole. Dropping a bad point could draw a link across a gap. */
export function parseHeat(body: unknown): HeatTrail[] | null {
    const trails = (body as { trails?: unknown } | null)?.trails;
    if (!Array.isArray(trails)) return null;
    const found: HeatTrail[] = [];
    for (const trail of trails) {
        if (!Array.isArray(trail?.walks) || !trail.walks.length || !Array.isArray(trail.parts) || !trail.parts.length)
            return null;
        const lines: Lines = [];
        for (const part of trail.parts) {
            if (
                !Number.isInteger(part?.n) ||
                part.n < 1 ||
                !Array.isArray(part.line) ||
                !part.line.length ||
                !part.line.every(isPlace)
            )
                return null;
            lines.push(part.line);
        }
        const walks: Ghost[] = [];
        for (const walk of trail.walks) {
            if (typeof walk?.uuid !== 'string' || !isNumber(walk.started_at_ms) || !isNumber(walk.distance_m))
                return null;
            walks.push({
                uuid: walk.uuid,
                shared: typeof walk.owner_username === 'string' || typeof walk.owner_name === 'string',
                name: typeof walk.name === 'string' ? walk.name : null,
                startedAtMs: walk.started_at_ms,
                distanceM: walk.distance_m,
                lines,
            });
        }
        found.push({ walks, parts: trail.parts });
    }
    return found;
}

/** Whether a `422` of the heat says the box was too wide (`api.error.out_of_range` on `bbox`). */
export function isTooWide(reply: Reply): boolean {
    const errors = (reply.body as { errors?: { bbox?: unknown } } | undefined)?.errors;
    return reply.status === 422 && Array.isArray(errors?.bbox) && errors.bbox.includes('api.error.out_of_range');
}

/** One trip: its numbers and its track, as `GET trips/{uuid}` has them. */
export interface ServerTrip {
    uuid: string;
    name: string | null;
    startedAtMs: number;
    utcOffsetS: number;
    /** Not set while the trip is still being recorded (on another device). */
    endedAtMs: number | null;
    distanceM: number | null;
    ascentM: number | null;
    durationS: number | null;
    /**
     * Who is reading: `friend` is a trip a friend shared (the cut trip), and has the sharer's name;
     * anything else is the account's own.
     */
    access: 'owner' | 'friend' | null;
    /** The sharer's name, for a friend's trip. */
    ownerName: string | null;
    /** Whether the share allows the GPX download (`cut`'s sibling `gpx`); only a friend's trip says, an own trip always may. */
    gpx: boolean;
    /**
     * `lon` and `lat`, the time (epoch milliseconds) and the height, one entry for each point, and the indices where a new
     * segment starts.
     */
    track: { lon: number[]; lat: number[]; t: Array<number | null>; ele: Array<number | null>; starts: number[] };
}

/** The trip and track of a `trip` answer, or `null` when it is not one. */
export function parseTrip(body: unknown): ServerTrip | null {
    const { trip, track } = (body ?? {}) as {
        trip?: Record<string, unknown> & { totals?: Record<string, unknown>; owner?: Record<string, unknown> };
        track?: Record<string, unknown>;
    };
    if (typeof trip?.uuid !== 'string' || !track) return null;
    const { lon, lat, t, ele, starts } = track;
    if (
        !Array.isArray(lon) ||
        !Array.isArray(lat) ||
        lon.length !== lat.length ||
        !lon.every(isNumber) ||
        !lat.every(isNumber)
    ) {
        return null;
    }
    const totals = trip.totals ?? {};
    return {
        uuid: trip.uuid,
        name: typeof trip.name === 'string' ? trip.name : null,
        startedAtMs: isNumber(trip.started_at_ms) ? trip.started_at_ms : 0,
        utcOffsetS: isNumber(trip.utc_offset_s) ? trip.utc_offset_s : 0,
        endedAtMs: isNumber(trip.ended_at_ms) ? trip.ended_at_ms : null,
        distanceM: isNumber(totals.distance_m) ? totals.distance_m : null,
        ascentM: isNumber(totals.ascent_m) ? totals.ascent_m : null,
        durationS: isNumber(totals.duration_s) ? totals.duration_s : null,
        access: trip.access === 'friend' ? 'friend' : trip.access === 'owner' ? 'owner' : null,
        ownerName: typeof trip.owner?.name === 'string' ? trip.owner.name : null,
        gpx: trip.access === 'friend' ? trip.gpx === true : true,
        track: {
            lon: lon as number[],
            lat: lat as number[],
            t: lon.map((_, i) => (Array.isArray(t) && isNumber(t[i]) ? (t[i] as number) : null)),
            ele: lon.map((_, i) => (Array.isArray(ele) && isNumber(ele[i]) ? (ele[i] as number) : null)),
            starts: Array.isArray(starts) ? starts.filter(isNumber) : [],
        },
    };
}

/** A trip of the account's list, as the finder shows it. */
export interface ListedTrip {
    uuid: string;
    name: string | null;
    startedAtMs: number;
    utcOffsetS: number;
    running: boolean;
    /**
     * When the server last heard of a trip that is not ended, once that is {@link QUIET_MS} ago; `null` for one with news of
     * late, an ended one, and one whose answer does not say.
     */
    quietSinceMs: number | null;
    distanceM: number | null;
}

/**
 * A trip with no news for this long is no longer said to be recorded: a pause, a dead phone and a walk nobody ended
 * all look like this from here.
 */
const QUIET_MS = 10 * 60_000;

/** The trips of a `GET trips` answer (the first page). */
export function parseListed(body: unknown): ListedTrip[] {
    const { trips, server_time: serverTime } = (body ?? {}) as { trips?: unknown; server_time?: unknown };
    if (!Array.isArray(trips)) return [];
    // Both times are the server's, so the device's own clock has no say.
    const now = Date.parse(String(serverTime));
    const listed: ListedTrip[] = [];
    for (const trip of trips as Array<Record<string, unknown> & { totals?: Record<string, unknown> }>) {
        if (typeof trip?.uuid !== 'string' || !isNumber(trip.started_at_ms)) continue;
        const running = !isNumber(trip.ended_at_ms);
        const heard = Date.parse(String(trip.updated_at));
        listed.push({
            uuid: trip.uuid,
            name: typeof trip.name === 'string' ? trip.name : null,
            startedAtMs: trip.started_at_ms,
            utcOffsetS: isNumber(trip.utc_offset_s) ? trip.utc_offset_s : 0,
            running,
            // A time that does not parse is `NaN`, which is older than nothing.
            quietSinceMs: running && now - heard >= QUIET_MS ? heard : null,
            distanceM: isNumber(trip.totals?.distance_m) ? trip.totals.distance_m : null,
        });
    }
    return listed;
}
