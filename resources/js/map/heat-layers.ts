// The heatmap (R30). The count determines the colour, and the stroke stays thin enough to trace
// separate trails. Isolated visits have a light rim, and so has every line over the photographs, where the dark end of the
// scale would be lost in a forest.
import type { CircleLayerSpecification, ExpressionSpecification, LineLayerSpecification } from 'maplibre-gl';

/** Lines and isolated visits share one source through a style change. */
export const HEAT_SOURCE = 'heat-cells';
const VISITS = 'heat-visits';

/** The rim of the lines, which is seen over Satellite alone (`rimmed`). */
export const HEAT_EDGE = 'heat-edge';

/** They sit above the route overview and below the place names. */
export const HEAT_LAYERS = [VISITS, HEAT_EDGE, HEAT_SOURCE];

/** Whether the lines have their rim: over the photographs, whichever way the map came to them. */
export const rimmed = (aerial: boolean) => (aerial ? 'visible' : 'none');

/** The seven stops shown in Layers and the light edge around what would be lost without it. */
export function heatLayers(
    [one, two, three, four, six, eight, twelve, edge]: readonly [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
    ],
    aerial = false,
): Array<CircleLayerSpecification | LineLayerSpecification> {
    const colour: ExpressionSpecification = [
        'interpolate',
        ['linear'],
        ['get', 'n'],
        1,
        one,
        2,
        two,
        3,
        three,
        4,
        four,
        6,
        six,
        8,
        eight,
        12,
        twelve,
    ];
    const visits: CircleLayerSpecification = {
        id: VISITS,
        type: 'circle',
        source: HEAT_SOURCE,
        filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-color': colour, 'circle-radius': 3, 'circle-stroke-width': 1, 'circle-stroke-color': edge },
    };
    const tracks: LineLayerSpecification = {
        id: HEAT_SOURCE,
        type: 'line',
        source: HEAT_SOURCE,
        filter: ['==', ['geometry-type'], 'LineString'],
        layout: { 'line-join': 'round', 'line-cap': 'round', 'line-sort-key': ['get', 'n'] },
        paint: {
            'line-color': colour,
            'line-width': ['interpolate', ['linear'], ['zoom'], 6, 1.1, 16, 2.4],
        },
    };
    const rim: LineLayerSpecification = {
        ...tracks,
        id: HEAT_EDGE,
        layout: { ...tracks.layout, visibility: rimmed(aerial) },
        paint: { 'line-color': edge, 'line-width': ['interpolate', ['linear'], ['zoom'], 6, 2.5, 16, 4.4] },
    };
    return [visits, rim, tracks];
}
