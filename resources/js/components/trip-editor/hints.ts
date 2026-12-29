// Optional hints use a measured rest or parking that is already visible in the local map style.
import type { Map as MapLibre } from 'maplibre-gl';
import type { Track } from '../../gpx/track';
import type { LatLon, Metres } from '../../record/types';

/** A concrete place to save, never a guess about a missing point on the walked line. */
export type Hint = LatLon & { kind: 'parking' | 'other'; minutes?: number };

/** Ignore short waits, the start of a recording and thinned tracks whose dwell time may be misleading. */
export function rest(track: Track, count?: number | null): Hint | undefined {
    if (!track.longestPause || (count != null && count !== track.pointCount)) return;
    const [index, duration] = track.longestPause;
    if (index <= 0 || index >= track.pointCount - 1 || duration < 300_000) return;
    return { kind: 'other', lat: track.lat[index]!, lon: track.lon[index]!, minutes: Math.floor(duration / 60_000) };
}

/** Search just a small square around the start, after the map has loaded its own POI layer. */
export function parking(map: MapLibre, start: LatLon): LatLon[] {
    if (!map.getLayer('poi') || map.getZoom() < 12) return [];
    const { x, y } = map.project([start.lon, start.lat]);
    return map
        .queryRenderedFeatures(
            [
                [x - 88, y - 88],
                [x + 88, y + 88],
            ],
            { layers: ['poi'] },
        )
        .flatMap((feature) => {
            if (feature.properties?.subclass !== 'parking' || feature.geometry.type !== 'Point') return [];
            const [lon, lat] = feature.geometry.coordinates;
            return typeof lon === 'number' && typeof lat === 'number' ? [{ lat, lon }] : [];
        });
}

/** A rendered parking symbol only qualifies if it is within a short walk of the first fix. */
export function nearestParking(start: LatLon, candidates: LatLon[], metres: Metres): Hint | undefined {
    let best = 100;
    let result: Hint | undefined;
    for (const p of candidates) {
        const distance = metres(p, start);
        if (distance <= best) {
            best = distance;
            result = { ...p, kind: 'parking' };
        }
    }
    return result;
}
