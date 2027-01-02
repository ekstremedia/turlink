// A plan is an independent line. Neither a GPX document nor an editor journal is a wire format.
import { kinds } from '../components/trip-editor/place-changes';
import type { Track } from '../gpx/track';
import type { RecordCore } from '../record/core';
import type { Metres } from '../record/types';
import { measure, position } from './measure';
import type { WalkPlace } from '../trips/story';
import type { TripAnswer } from '../trips/server-trip';

export { measure };

/** Longitude, latitude and an optional elevation. */
export type Point = [number, number, number | null];
/** No UUID, privacy switches or distances from the original start. */
export type Place = Pick<WalkPlace, 'kind' | 'lat' | 'lon' | 'name' | 'note'>;
/** Credit comes from a server-confirmed publication, including any upstream source. */
export interface SourceCredit {
    id: string;
    revision: string;
    title: string;
    author: string | null;
    licence: string;
    original?: SourceCredit | null;
}
/** The only editable fields of a private copy. Credit is assigned by the server. */
export interface RouteData {
    title: string;
    description: string;
    segments: Point[][];
    places: Place[];
    source: 'gpx' | 'drawing' | 'walk' | 'copy';
    credit?: SourceCredit;
}
/** Save the revision that was opened, never one learned from a later list read. */
export interface Plan {
    id: string;
    revision: number;
    route: RouteData;
    /** A transient draft of a public route, never the id of a private plan to overwrite. */
    amendment?: Publication;
}
/** A submitted snapshot, including its public details and credit. */
export interface Snapshot extends RouteData {
    activity: string;
    grade: string;
    finish: string;
    months: number[];
    suitable: string[];
    access: string;
    author: string | null;
    walked_on?: string | null;
    /** Earlier submissions recorded only the month. */
    month?: string | null;
    duration_s: number | null;
    licence: string;
    changes: string;
    /** In metres, there and back when it is walked so. Null without heights. */
    ascent_m?: number | null;
}
/** An approved edition, pinned to both the map version and the route's own revision number. */
export interface Publication {
    id: string;
    revision: number;
    version_id: string;
    route: Snapshot;
}
/** Only a synced recording can send an owner revision and point indexes. */
export interface Source {
    /** The first time in the line, for the public calendar day. The timestamp is never part of RouteData. */
    startedAtMs?: number;
    /** A walk recorded in TurLink: how many metres of each end its owner hides. A prepared route has no such number. */
    hide?: number;
    route: RouteData;
    trip?: { trip_id: string; trip_revision: string };
    /** Recording-only inputs to the preview. Never serialize these with the suggestion. */
    recording?: { along: number[]; placeIds: string[]; times: number[] };
    plan?: { plan_id: string; plan_revision: number };
    version?: { id: string; revision: number; route: Snapshot };
    amendment?: Publication;
}

/** The server takes this much text for a place (`route_plans.rs`). The place editor stops there, a file from elsewhere need not. */
export function tooLong({ name, note }: Pick<Place, 'name' | 'note'>) {
    return !/^.{0,120}$/su.test(name ?? '') || !/^.{0,500}$/su.test(note ?? '');
}

/** A file can break a name over several lines. The server refuses the breaks, which mean nothing. */
const oneLine = (name: string) => name.replace(/[\s\p{Cc}]+/gu, ' ').trim();

/** Read precisely the active line and no secondary routes, sensors, times or original GPX bytes. */
export function fromFile(track: Track, name: string, plan?: Plan): Source {
    const segments = track.starts.map((start, i) => {
        const points: Point[] = [];
        for (let j = start; j < (track.starts[i + 1] ?? track.pointCount); j++) {
            const h = track.ele[j]!;
            points.push([track.lon[j]!, track.lat[j]!, Number.isFinite(h) ? h : null]);
        }
        return points;
    });
    return {
        // Never the time in the file's metadata, which is often when the file was made.
        startedAtMs: track.timeMs?.find(Number.isFinite),
        route: {
            title: oneLine(track.title || name.replace(/\.gpx$/i, '')),
            description: track.description ?? '',
            segments,
            places: track.waypoints.map(({ lat, lon, name, sym, desc }) => ({
                lat,
                lon,
                name: name && oneLine(name),
                kind: sym && kinds.includes(sym) ? sym : 'other',
                note: desc,
            })),
            source: plan?.route.source ?? (track.edit.drawn ? 'drawing' : 'gpx'),
            ...(plan?.route.credit ? { credit: plan.route.credit } : {}),
        },
        ...(plan?.amendment
            ? { amendment: plan.amendment }
            : plan
              ? { plan: { plan_id: plan.id, plan_revision: plan.revision } }
              : {}),
    };
}

/** Match the server’s visible_at filter. Offer only eligible places for publication. */
export function fromWalk(walk: TripAnswer, uuid: string, revision: string, hide: number): Source {
    const { track, places } = walk;
    const segments: Point[][] = [];
    const starts = new Set(track.starts);
    for (let i = 0; i < track.count; i++) {
        if (!i || starts.has(i)) segments.push([]);
        segments.at(-1)!.push([track.lon[i]!, track.lat[i]!, track.ele[i] ?? null]);
    }
    const visible = (places ?? []).filter(
        (p) => p.only_for_me === false && (p.show_near_ends === true || (p.edge_m ?? -1) >= hide),
    );
    return {
        startedAtMs: walk.startedAtMs ?? track.t[0],
        hide,
        trip: { trip_id: uuid, trip_revision: revision },
        recording: { along: visible.map((p) => p.along_m), placeIds: visible.map((p) => p.uuid), times: track.t },
        route: {
            title: walk.name ?? '',
            description: walk.description ?? '',
            source: 'walk',
            segments,
            places: visible.map(({ kind, lat, lon, name, note }) => ({ kind, lat, lon, name, note })),
        },
    };
}

/** The preview counts straight joins. Positions of saved places and private margins use recorded metres only. */
export function publicationLine(segments: Point[][], distance: Metres) {
    const points = segments.length === 1 ? segments[0]! : segments.flat();
    const along = measure(points, distance);
    const recorded = segments.length === 1 ? along : new Float64Array(points.length);
    const parts: { index: number; offset: number; metres: number }[] = [];
    const gaps: number[] = [];
    let offset = 0;
    for (const [index, line] of segments.entries()) {
        if (!line.length) continue;
        if (offset) gaps.push(offset);
        const start = offset ? recorded[offset - 1]! : 0;
        const end = offset + line.length;
        if (along !== recorded) {
            for (let i = offset; i < end; i++) recorded[i] = start + (along[i]! - along[offset]!);
        }
        if (line.length > 1) parts.push({ index, offset, metres: recorded[end - 1]! - start });
        offset = end;
    }
    return { points, along, recorded, parts, gaps };
}

/** Prefer a short private margin on shorter walks to silently cutting the entire route. */
export function initialCut(along: Float64Array, margin = 200) {
    const total = along.at(-1) ?? 0;
    const hide = Math.min(total / 5, margin);
    let a = 0,
        b = along.length - 1;
    while (a < b && along[a]! < hide) a++;
    while (b > a && total - along[b]! < hide) b--;
    return a < b && along[b]! > along[a]! ? ([a, b] as const) : ([0, along.length - 1] as const);
}

/** Private zones stay on this device. Check the whole line including straight legs crossing a zone. */
export async function checkZones(route: RouteData, core: RecordCore) {
    const [{ idbStore }, { checkedCut }] = await Promise.all([import('../record/store'), import('../record/zones')]);
    const zones = await (await idbStore()).zones();
    if (!zones.length) return true;
    const lines = route.segments.map((segment) => segment.map(([x, y]): [number, number] => [x, y]));
    let clear = true;
    for (const zone of zones) {
        // An unreadable check is not an overlap the author can choose to publish.
        const centre = checkedCut(zone);
        if (!centre) throw new Error('Invalid zone');
        const distance = core.distanceToLine(lines, centre);
        if (distance === null || !Number.isFinite(distance) || distance < 0) throw new Error('Invalid zone distance');
        const inside = (place: { lat: number; lon: number }) => {
            const metres = core.distance(centre, place);
            if (!Number.isFinite(metres) || metres < 0) throw new Error('Invalid point distance');
            return metres <= centre.radius;
        };
        if (
            distance <= centre.radius ||
            route.places.some(inside) ||
            route.segments.some((segment) => segment.some((p) => inside(position(p))))
        )
            clear = false;
    }
    return clear;
}

/** Reopen the approved or saved snapshot with every visible place and note. No server id goes into GPX. */
export function planBytes(route: RouteData, times?: Float64Array): ArrayBuffer {
    const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const tag = (name: string, text: string | null) => (text ? `<${name}>${escape(text)}</${name}>` : '');
    const title = tag('name', route.title) + tag('desc', route.description);
    const xml = [
        '<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="TurLink" xmlns="http://www.topografix.com/GPX/1/1">',
        '<metadata>',
        title,
        '</metadata>',
    ];
    for (const p of route.places)
        xml.push(
            `<wpt lat="${p.lat}" lon="${p.lon}">`,
            tag('name', p.name),
            tag('desc', p.note),
            tag('sym', p.kind),
            '</wpt>',
        );
    xml.push('<trk>', title);
    let i = 0;
    for (const segment of route.segments) {
        xml.push('<trkseg>');
        for (const [lon, lat, h] of segment) {
            const time = times?.[i++];
            const stamp = time != null && Number.isFinite(time) ? tag('time', new Date(time).toISOString()) : '';
            xml.push(`<trkpt lat="${lat}" lon="${lon}">${h === null ? '' : '<ele>' + h + '</ele>'}${stamp}</trkpt>`);
        }
        xml.push('</trkseg>');
    }
    return new TextEncoder().encode(xml.join('') + '</trk></gpx>').buffer as ArrayBuffer;
}

/** What the author can change, to tell whether two versions of a plan are the same. The server adds the names in a credit. */
export function contentOf({ title, description, segments, places }: RouteData) {
    return JSON.stringify([title, description, segments, places.map((p) => [p.kind, p.lat, p.lon, p.name, p.note])]);
}

/** Commands opened from either editor or from the finder’s one-time fragment. */
export type Action =
    | 'submissions'
    | 'library'
    | 'submit'
    | 'save'
    | 'photos'
    | 'save-as'
    | 'copy'
    | 'leave'
    | `plan=${string}`
    | `amend=${string}`
    | `revision=${string}`;
