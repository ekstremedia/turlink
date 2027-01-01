// One trip, read for the review and for following: from the device's own originals, or from the server through `/account`, which
// is the one policy that says who reads a trip (`TripPolicy`). Both end as the same `ReviewTrip`.
import type { I18n } from '../i18n';
import { sameCut, selection } from '../mark/replay';
import type { RecordCore } from '../record/core';
import { dateName, profileSamples } from '../record/format';
import { cutKey, uncut } from '../record/tracks';
import type { TripRecord } from '../record/types';
import { parseTrip, type Lines, type ServerTrip, type SharedListed } from './api';
import type { ReviewTrip, TripsDeps } from './types';

/** The points a reviewed or followed trip is read at: enough for a line the eye cannot tell, and for the 50 m of following. */
export const ROUTE_POINTS = 2_000;

/** When a walk of the device begins: a cut start moves it. */
export const startOf = (trip: TripRecord) => trip.cut?.startedAtMs ?? trip.startedAtMs;
export const nameOfDevice = (trip: TripRecord, t: I18n['t']) =>
    trip.typedName ?? trip.name ?? dateName(startOf(trip), trip.utcOffsetS, t);

/** Both list and detail return SharedSummary. The seen flag is independent of the grant. */
export function grant(value: unknown) {
    const row = value as { cut?: unknown; gpx?: unknown; updated_at?: unknown; owner?: unknown };
    return JSON.stringify([row.cut, row.gpx, row.updated_at, row.owner]);
}

/** A point of a trip as the review reads it, from the device's originals or from the server's track. */
interface ReviewPoint {
    lon: number;
    lat: number;
    ele: number | null;
    t: number | null;
    newSegment: boolean;
}

/** The heights and the times of `points` segment by segment, as the core takes them. */
function runsOf(points: ReviewPoint[]) {
    const heights: Array<Array<number | null>> = [];
    const times: Array<Array<number | null>> = [];
    for (const point of points) {
        if (point.newSegment || heights.length === 0) {
            heights.push([]);
            times.push([]);
        }
        heights[heights.length - 1]!.push(point.ele);
        times[times.length - 1]!.push(point.t);
    }
    return { heights, times };
}

/** The line through a flat list of points: a segment for every stretch between two breaks, one of a single place left out. */
export function segmentsOf(points: Array<{ lon: number; lat: number; newSegment: boolean }>): Lines {
    const segments: Lines = [];
    points.forEach(({ lon, lat, newSegment }, i) => {
        if (newSegment || i === 0) segments.push([]);
        segments[segments.length - 1]!.push([lon, lat]);
    });
    return segments.filter((segment) => segment.length > 1);
}

/** Heights of the track the reader may see, smoothed per segment just as in the recorder. */
export function smoothTrack(points: ReviewPoint[], core: RecordCore | null) {
    const { heights, times } = runsOf(points);
    return core?.smoothHeights(heights, times)?.flat() ?? [];
}

/** The places of a trip as the review needs them: segments and the profile's samples, from a flat list of points. */
function build(
    head: Pick<
        ReviewTrip,
        'uuid' | 'name' | 'startedAtMs' | 'distanceM' | 'ascentM' | 'durationS' | 'onDevice' | 'onServer' | 'shared'
    > &
        Pick<ReviewTrip, 'endedAtMs' | 'utcOffsetS' | 'running' | 'cut'>,
    points: ReviewPoint[],
    core: RecordCore | null,
): ReviewTrip {
    let alongM = 0;
    const along: number[] = [];
    points.forEach((point, i) => {
        const before = points[i - 1];
        // A break adds no length (R27: the same as the core's route); with no core the line has no measure and the numbers
        // of the trip stand.
        if (before && !point.newSegment && core) alongM += core.distance(before, point);
        along.push(alongM);
    });
    const scale = core || !head.distanceM || alongM === 0 ? 1 : head.distanceM / alongM;
    // The profile's heights are smoothed as every height is (R48); with no core there is none to show.
    const shown = smoothTrack(points, core);
    const taken = profileSamples(
        points.map((point, i) => ({ point, ele: shown[i] ?? null, alongM: along[i]! * scale })),
    );
    return {
        ...head,
        segments: segmentsOf(points),
        samples: taken.map(({ point, ele, alongM: metres }) => ({
            at: [point.lon, point.lat],
            ele,
            alongM: metres,
        })),
    };
}

/** The points of a trip the server answered, with the breaks marked. */
export function pointsOf(trip: ServerTrip) {
    const starts = new Set(trip.track.starts);
    return trip.track.lon.map((lon, i) => ({
        lon,
        lat: trip.track.lat[i]!,
        ele: trip.track.ele[i] ?? null,
        t: trip.track.t[i] ?? null,
        newSegment: starts.has(i),
    }));
}

/** `previewOf`: the simulated replay the list offered of a trip, which is forgotten when the server's cut is another now. */
export function createReader(
    deps: Pick<TripsDeps, 'api' | 'device' | 'signedIn' | 't'>,
    previewOf: (uuid: string) => SharedListed['preview'],
    forgetPreview: (uuid: string) => void,
) {
    async function loadFromDevice(trip: TripRecord, core: RecordCore | null): Promise<ReviewTrip | null> {
        // A trip of one fix, or of fixes all in a hidden zone, still opens: it has no line to draw, and its menu has the GPX (a
        // walk the server refused is kept on the device for exactly that).
        const { cut } = trip;
        const kept = uncut(await deps.device.fixes(trip.uuid), cut).filter((fix) => !fix.hidden);
        const points = kept.map((fix) => ({
            lon: fix.lon,
            lat: fix.lat,
            ele: fix.ele ?? null,
            t: fix.t,
            newSegment: fix.gap === true,
        }));
        const { heights, times } = runsOf(points);
        return build(
            {
                uuid: trip.uuid,
                name: nameOfDevice(trip, deps.t),
                startedAtMs: startOf(trip),
                endedAtMs: cut?.endedAtMs ?? trip.endedAtMs ?? null,
                utcOffsetS: trip.utcOffsetS,
                distanceM: cut?.distanceM ?? trip.distanceM,
                ascentM: cut ? (cut.ascentM ?? null) : core ? core.ascent(heights, times) : null,
                durationS: cut?.durationS ?? trip.runMs / 1000,
                onDevice: true,
                onServer: deps.signedIn() && (trip.created || trip.putSent === true),
                shared: null,
                cut: cutKey(cut),
            },
            points,
            core,
        );
    }

    async function loadFromServer(
        uuid: string,
        core: RecordCore | null,
        stale?: AbortSignal,
    ): Promise<ReviewTrip | null> {
        const reply = await deps.api.trip(uuid, ROUTE_POINTS, stale);
        if (stale?.aborted) return null;
        const trip = reply.status === 200 ? parseTrip(reply.body) : null;
        if (import.meta.env.MODE === 'mark-map' && stale) {
            const previous = previewOf(uuid);
            if (previous && (!trip || trip.track.lon.length < 2 || !sameCut(previous, selection(reply.body?.trip)))) {
                forgetPreview(uuid);
                return null;
            }
        }
        // A one-fix visit has a heatmap dot and the same review as a one-fix walk on this device.
        // An empty cut still has nothing to open.
        if (!trip || !trip.track.lon.length) return null;
        const review = build(
            {
                uuid,
                name: trip.name ?? dateName(trip.startedAtMs, trip.utcOffsetS, deps.t),
                startedAtMs: trip.startedAtMs,
                endedAtMs: trip.endedAtMs,
                utcOffsetS: trip.utcOffsetS,
                distanceM: trip.distanceM,
                ascentM: trip.ascentM,
                durationS: trip.durationS,
                onDevice: false,
                // The owner's rows (share sheet, page, rename, delete) are offered on the server's word that the trip is ours; a
                // friend's trip, and an answer that does not say, get none of them.
                onServer: trip.access === 'owner',
                running: trip.endedAtMs === null,
                shared: trip.access === 'friend' ? { owner: trip.ownerName ?? '', gpx: trip.gpx } : null,
            },
            pointsOf(trip),
            core,
        );
        if (review.shared) review.authorization = { grant: grant(reply.body?.trip), until: reply.shareUntil };
        if (import.meta.env.MODE === 'mark-map' && review) review.preview = reply.body?.mark_preview === true;
        return review;
    }

    return { loadFromDevice, loadFromServer };
}
