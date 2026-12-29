// Geometry for the pointer preview. Only a released gesture reaches the GPX editor and its history.
import type { Position } from '../gpx/editing';
import type { Track } from '../gpx/track';
import { metresPerPixel, placeOnLeg } from '../gpx/hit';
import type { EditMap } from './edit-layer';

/** The part of a line between two coordinates nearest the pointer, in the local plane. */
function foot(p: Position, a: Position, b: Position, cosine: number) {
    const x = (b.lon - a.lon) * cosine,
        y = b.lat - a.lat;
    const length = x * x + y * y;
    if (!length) return null;
    const t = Math.max(0, Math.min(1, ((p.lon - a.lon) * cosine * x + (p.lat - a.lat) * y) / length));
    const lon = a.lon + t * (b.lon - a.lon),
        lat = a.lat + t * y;
    return { lon, lat, distance: Math.hypot((lon - p.lon) * cosine, lat - p.lat) * 111_320 };
}

/** Cache only legs intersecting this view. A long leg can cross the screen with both ends outside it. */
export function legsInView(track: Track, map: EditMap) {
    const bounds = map.getBounds();
    const west = bounds.getWest(),
        east = bounds.getEast(),
        south = bounds.getSouth(),
        north = bounds.getNorth();
    const indices: number[] = [];
    let segment = 1;
    for (let i = 1; i < track.pointCount; i++) {
        if (track.starts[segment] === i) {
            segment++;
            continue;
        }
        const ax = track.lon[i - 1]!,
            ay = track.lat[i - 1]!,
            bx = track.lon[i]!,
            by = track.lat[i]!;
        if (
            (ax < west && bx < west) ||
            (ax > east && bx > east) ||
            (ay < south && by < south) ||
            (ay > north && by > north)
        )
            continue;
        indices.push(i - 1);
        // A view this crowded cannot distinguish an insertion from a vertex. Zoom in or use Add.
        if (indices.length > 1200) return [];
    }
    return indices;
}

/** A grip between two points, with room either side for the vertices themselves. */
export function between(track: Track, indices: number[], p: Position, tolerance: number) {
    let best = tolerance;
    let found: (Position & { index: number }) | null = null;
    const cosine = Math.cos((p.lat * Math.PI) / 180);
    for (const index of indices) {
        const a = vertex(track, index),
            b = vertex(track, index + 1);
        const near = foot(p, a, b, cosine);
        if (!near || near.distance > best) continue;
        if ([a, b].some((q) => Math.hypot((p.lon - q.lon) * cosine, p.lat - q.lat) * 111_320 <= tolerance)) return null;
        best = near.distance;
        found = { index, lon: near.lon, lat: near.lat };
    }
    return found;
}

/** Positions are read from columns only when a gesture needs them. */
export const vertex = (track: Track, i: number): Position => ({ lon: track.lon[i]!, lat: track.lat[i]! });

/** Ease each bend halfway towards the chord between its neighbours. Keep straight runs and endpoints fixed. */
export function smoothBends(track: Track, selection: number[]) {
    const breaks = new Set(track.starts);
    const indices: number[] = [];
    const points: Position[] = [];
    // Read every neighbour from the original shape so the order the points were picked cannot bias the curve.
    for (const i of selection) {
        if (i <= 0 || i + 1 >= track.pointCount || breaks.has(i) || breaks.has(i + 1)) continue;
        const p = vertex(track, i),
            a = vertex(track, i - 1),
            b = vertex(track, i + 1);
        if (Math.abs(p.lon - a.lon) > 180 || Math.abs(p.lon - b.lon) > 180) continue;
        const near = foot(p, a, b, Math.cos((p.lat * Math.PI) / 180));
        if (near && near.distance < 0.001) continue;
        // A spike that returns to its starting point has a zero-length chord.
        const target = near ?? a;
        indices.push(i);
        points.push({ lon: (p.lon + target.lon) / 2, lat: (p.lat + target.lat) / 2 });
    }
    return { indices, points };
}

/** Translate every held point by the same offset, including a selection spanning a break. */
export function translate(track: Track, indices: number[], index: number, p: Position) {
    const dx = p.lon - track.lon[index]!,
        dy = p.lat - track.lat[index]!;
    return indices.map((i) => ({ lon: track.lon[i]! + dx, lat: track.lat[i]! + dy }));
}

/** Each adjoining leg has an independent quadratic Bézier control. Breaks never have handles across them. */
export function controls(track: Track, index: number) {
    return [index - 1, index]
        .filter((i) => i >= 0 && i + 1 < track.pointCount && !track.starts.includes(i + 1))
        .map((i) => ({ index: i, ...placeOnLeg(track, i, 0.5) }));
}

/** Only the interior samples are new. GPX preserves the original endpoints and all their measurements. */
export function bend(track: Track, after: number, control: Position): Position[] {
    const a = vertex(track, after),
        b = vertex(track, after + 1);
    return Array.from({ length: 11 }, (_, i) => {
        const t = (i + 1) / 12,
            u = 1 - t;
        return {
            lon: u * u * a.lon + 2 * u * t * control.lon + t * t * b.lon,
            lat: u * u * a.lat + 2 * u * t * control.lat + t * t * b.lat,
        };
    });
}

/** Snap against visible tracks and minor roads only. No route data leaves the page. */
export function pathAt(map: EditMap, x: number, y: number, p: Position) {
    const layers = ['track', 'road-service-fill', 'road-minor-fill'].filter((id) => map.getLayer(id));
    if (!layers.length || map.getZoom() < 12) return null;
    const reach = 12;
    const hits = map.queryRenderedFeatures(
        [
            [x - reach, y - reach],
            [x + reach, y + reach],
        ],
        { layers },
    );
    let best = metresPerPixel(map.getZoom(), p.lat) * reach;
    let found: Position | null = null;
    const cosine = Math.cos((p.lat * Math.PI) / 180);
    for (const { geometry: g } of hits) {
        const lines = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
        for (const line of lines) {
            let a: Position | undefined;
            for (const c of line) {
                const b = { lon: c[0]!, lat: c[1]! };
                const near = a && foot(p, a, b, cosine);
                if (near && near.distance < best) {
                    best = near.distance;
                    found = { lon: near.lon, lat: near.lat };
                }
                a = b;
            }
        }
    }
    return found;
}
