// Thin lines over both paper and imagery (R30). A fine contrasting edge keeps purple visible on dark
// ground and yellow on light ground. Colour depends only on the number of walks, never on the camera.
import type { CircleLayerSpecification, ExpressionSpecification, LineLayerSpecification } from 'maplibre-gl';

/** The existing source id is shared with the map's layer and restoration checks. */
export const HEAT_SOURCE = 'heat-cells';
const VISITS = 'heat-visits';
const EDGE = 'heat-edge';

/** The layers from bottom to top. */
export const HEAT_LAYERS = [VISITS, EDGE, HEAT_SOURCE];

/** The contrasting edge is quieter than the line. */
export const heatStrength = (layer: string) => (layer === EDGE ? 0.62 : 0.94);

/** One walk, four walks and twelve or more. */
export function heatLayers([low, mid, high, light, dark]: readonly [string, string, string, string, string]): Array<
    CircleLayerSpecification | LineLayerSpecification
> {
    const colour: ExpressionSpecification = ['interpolate', ['linear'], ['get', 'n'], 1, low, 4, mid, 12, high];
    const edge: ExpressionSpecification = ['case', ['<', ['get', 'n'], 3], light, dark];
    const visits: CircleLayerSpecification = {
        id: VISITS,
        type: 'circle',
        source: HEAT_SOURCE,
        filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-color': colour, 'circle-radius': 3, 'circle-stroke-width': 1, 'circle-stroke-color': edge },
    };
    const tracks = [EDGE, HEAT_SOURCE].map((id): LineLayerSpecification => ({
        id,
        type: 'line',
        source: HEAT_SOURCE,
        filter: ['==', ['geometry-type'], 'LineString'],
        layout: { 'line-join': 'round', 'line-cap': 'round', 'line-sort-key': ['get', 'n'] },
        paint: {
            'line-color': id === EDGE ? edge : colour,
            'line-width': ['interpolate', ['linear'], ['zoom'], 6, id === EDGE ? 2.2 : 1.1, 16, id === EDGE ? 4 : 2.4],
            'line-opacity': ['interpolate', ['linear'], ['get', 'n'], 1, 0.72, 4, 1],
        },
    }));
    return [visits, ...tracks];
}
