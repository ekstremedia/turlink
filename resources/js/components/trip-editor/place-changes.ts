// Markers in either editor use the same draft fields. GPX symbols are free text and stay unchanged on rename.
import type { Track, Waypoint } from '../../gpx/track';
import type { LatLon, Metres } from '../../record/types';
import type { WalkPlace } from '../../trips/story';

/** The grid starts with the most common stops. */
export const kinds = [
    'parking',
    'toilet',
    'view',
    'water',
    'campfire',
    'swimming',
    'caution',
    'bus',
    'shop',
    'hut',
    'shelter',
    'bench',
    'fishing',
    'danger',
    'other',
];

/** Convert the list the walk owner sees to the map's waypoint model. */
export function waypoint(p: WalkPlace, fallback: string, elevation: number | null = null): Waypoint {
    return { lat: p.lat, lon: p.lon, ele: elevation, name: p.name?.trim() || fallback, sym: p.kind, desc: p.note };
}

/** Distance to the closer end of the current line, for the owner's sharing choice. */
export function edgeDistance(line: Track, at: LatLon, distance?: Metres) {
    if (!distance || !line.pointCount) return;
    return Math.min(...[0, line.pointCount - 1].map((i) => distance(at, { lat: line.lat[i]!, lon: line.lon[i]! })));
}
