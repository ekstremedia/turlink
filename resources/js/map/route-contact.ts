// The point pressed and two ends of the selected trail. Use the preview once it arrives, never
// the cut ends of a vector tile. The source contains no identifiers and lives only with the selection.
import type { GeoJSONSource, Map as MapLibreMap } from 'maplibre-gl';
import type { Pieces } from './route-layer';

const ID = 'route-contact';
const DOT = 'route-contact-dot';

/** Contact points of a selected trail, drawn above its line and below the place names. */
export function routeContact(map: MapLibreMap) {
    let previous = '';
    function clear() {
        if (!map.getStyle()) return;
        if (map.getLayer(DOT)) map.removeLayer(DOT);
        if (map.getLayer(ID)) map.removeLayer(ID);
        if (map.getSource(ID)) map.removeSource(ID);
        previous = '';
    }

    function show(lines: Pieces | undefined, at?: [number, number], walk = false) {
        if (!map.getSource('position-ring')) return;
        const a = lines?.[0]?.[0];
        const b = lines?.at(-1)?.at(-1);
        const ends = a && b && (a[0] !== b[0] || a[1] !== b[1]) ? [a, b] : [];
        if (!at && !ends.length) return clear();
        const points = at ? [...ends, at] : ends;
        const key = String(walk) + String(at) + points.join();
        const source = map.getSource<GeoJSONSource>(ID);
        if (source && key === previous) return;
        previous = key;
        const data = {
            type: 'FeatureCollection' as const,
            features: points.map((coordinates) => ({
                type: 'Feature' as const,
                properties: { ring: coordinates === at, walk },
                geometry: { type: 'Point' as const, coordinates },
            })),
        };
        if (source) return void source.setData(data);
        const colour = (token: string) => getComputedStyle(map.getContainer()).getPropertyValue(token).trim();
        const edge = ['case', ['get', 'walk'], colour('--track'), colour('--found-route')] as unknown as string;
        const anchor = map.getLayer('water-name') ? 'water-name' : undefined;
        map.addSource(ID, { type: 'geojson', data });
        map.addLayer(
            {
                id: ID,
                type: 'circle',
                source: ID,
                paint: {
                    'circle-radius': ['case', ['get', 'ring'], 6, 4],
                    'circle-color': colour('--ring'),
                    'circle-stroke-width': ['case', ['get', 'ring'], 3, 3.2],
                    'circle-stroke-color': edge,
                },
            },
            anchor,
        );
        map.addLayer(
            {
                id: DOT,
                type: 'circle',
                source: ID,
                filter: ['==', ['get', 'ring'], true],
                paint: { 'circle-color': edge, 'circle-radius': 3 },
            },
            anchor,
        );
    }
    return { show, clear };
}
