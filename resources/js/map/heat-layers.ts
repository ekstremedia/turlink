// The heatmap (R30). The count determines the colour, and the stroke stays thin enough to trace
// separate trails. A soft glow and a light edge keep them visible over the ground.
import type {
    BackgroundLayerSpecification,
    CircleLayerSpecification,
    ExpressionSpecification,
    LineLayerSpecification,
} from 'maplibre-gl';

/** Lines and isolated visits share one source through a style change. */
export const HEAT_SOURCE = 'heat-cells';
const VEIL = 'heat-veil';
const VISITS = 'heat-visits';
const GLOW = 'heat-glow';
const INNER = 'heat-inner';
const EDGE = 'heat-edge';

/** The layers from bottom to top. The route overview goes between the ground and the visits. */
export const HEAT_LAYERS = [VEIL, VISITS, GLOW, INNER, EDGE, HEAT_SOURCE];

const strengths: Record<string, number> = { [GLOW]: 0.15, [INNER]: 0.2, [EDGE]: 0.85 };

/** A selection dims the trails. The veil stays over the outdoor map alone. */
export function heatStrength(layer: string, quiet = false, aerial = false) {
    if (layer === VEIL) return aerial ? 0 : 0.42;
    return (strengths[layer] ?? 1) * (quiet ? 0.32 : 1);
}

/** The seven stops shown in Layers, the light edge and the outdoor veil. */
export function heatLayers([one, two, three, four, six, eight, twelve, edge, veil]: readonly [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
]): Array<BackgroundLayerSpecification | CircleLayerSpecification | LineLayerSpecification> {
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
    const ground: BackgroundLayerSpecification = {
        id: VEIL,
        type: 'background',
        paint: { 'background-color': veil },
    };
    const visits: CircleLayerSpecification = {
        id: VISITS,
        type: 'circle',
        source: HEAT_SOURCE,
        filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-color': colour, 'circle-radius': 3, 'circle-stroke-width': 1, 'circle-stroke-color': edge },
    };
    const tracks = [GLOW, INNER, EDGE, HEAT_SOURCE].map((id): LineLayerSpecification => {
        // A narrow halo outside the edge for repeated visits. No change to the line width at any count.
        const width = (stroke: number): number | ExpressionSpecification => {
            if (id === HEAT_SOURCE) return stroke;
            if (id === EDGE) return stroke + 1.8;
            const spread = id === GLOW ? 6 : 3;
            return ['interpolate', ['linear'], ['get', 'n'], 1, stroke, 4, stroke + spread * 0.65, 12, stroke + spread];
        };
        return {
            id,
            type: 'line',
            source: HEAT_SOURCE,
            filter: ['==', ['geometry-type'], 'LineString'],
            layout: { 'line-join': 'round', 'line-cap': 'round', 'line-sort-key': ['get', 'n'] },
            paint: {
                'line-color': id === EDGE ? edge : colour,
                'line-width': ['interpolate', ['linear'], ['zoom'], 6, width(1.1), 16, width(2.4)],
            },
        };
    });
    return [ground, visits, ...tracks];
}
