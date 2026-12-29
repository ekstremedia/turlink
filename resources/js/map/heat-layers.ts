// How the heatmap looks (R30): glowing trails, made of three bands inside each other, warmer the more trips went there. A band is
// flat and has its strength as a whole (`line-layer-opacity`), so that trails that meet or cross are never darker for it.
//
// From afar the trails have a width of their own, to be seen in a whole country. From about zoom 15 they grow with the ground:
// they are made of cells of 50 m of the plane (25 m in Norway), and a thin line close in would say more than is known.
import type { CircleLayerSpecification, ExpressionSpecification, LineLayerSpecification } from 'maplibre-gl';

/** One source holds both trails and isolated visits. */
export const HEAT_SOURCE = 'heat-cells';
const VISITS = 'heat-visits';

/** By the zoom, through these stops: a zoom, a value, a zoom, a value. */
const linear = (...stops: number[]) => ['interpolate', ['linear'], ['zoom'], ...stops] as ExpressionSpecification;
/** The same on the curve of the ground itself, which is twice as wide on the screen at each zoom. */
const doubling = (...stops: number[]) =>
    ['interpolate', ['exponential', 2], ['zoom'], ...stops] as ExpressionSpecification;
/** The middle of a trail and a single visit fade at the same rate as the map zooms in. */
const CORE_STRENGTH = linear(13, 0.95, 15.5, 0.9, 17, 0.4);

const BANDS: Record<
    string,
    { width: ExpressionSpecification; blur: ExpressionSpecification; strength: ExpressionSpecification }
> = {
    'heat-glow': {
        width: doubling(5, 14, 13, 15, 15, 22, 18, 150, 22, 2400),
        blur: linear(13, 8, 15, 10, 18, 40),
        strength: linear(13, 0.38, 17, 0.34),
    },
    'heat-halo': {
        width: doubling(5, 8, 13, 9, 15, 13, 18, 92, 22, 1470),
        blur: linear(13, 4, 15, 5, 18, 24),
        strength: linear(13, 0.4, 17, 0.34),
    },
    'heat-cells': {
        width: doubling(5, 3.6, 13, 4.6, 15, 6.5, 18, 46, 22, 736),
        blur: linear(13, 0.8, 15, 1.2, 18, 16),
        strength: CORE_STRENGTH,
    },
};

/** The layers' ids, from the bottom up. */
export const HEAT_LAYERS = [VISITS, ...Object.keys(BANDS)];

/** How strong a layer of the heat is while it is there, for its fade. */
export const heatStrength = (layer: string) => (layer === VISITS ? CORE_STRENGTH : BANDS[layer]!.strength);

/** The layers, in the colours of one trip, of four and of twelve or more. */
export function heatLayers([low, mid, high]: readonly [string, string, string]): Array<
    CircleLayerSpecification | LineLayerSpecification
> {
    const colour: ExpressionSpecification = ['interpolate', ['linear'], ['get', 'n'], 1, low, 4, mid, 12, high];
    // MapLibre simplifies a very short line away when zoomed out. A visit on its own stays a soft dot.
    const visits: CircleLayerSpecification = {
        id: VISITS,
        type: 'circle',
        source: HEAT_SOURCE,
        filter: ['==', ['geometry-type'], 'Point'],
        paint: {
            'circle-color': colour,
            'circle-radius': doubling(5, 6, 13, 7, 15, 10, 18, 65, 22, 1040),
            'circle-blur': 0.85,
            'circle-pitch-alignment': 'map',
        },
    };
    const trails = Object.entries(BANDS).map(([id, { width, blur }]): LineLayerSpecification => ({
        id,
        type: 'line',
        source: HEAT_SOURCE,
        filter: ['==', ['geometry-type'], 'LineString'],
        // Where a busy trail meets a quiet one, the busy one lies on top.
        layout: { 'line-join': 'round', 'line-cap': 'round', 'line-sort-key': ['get', 'n'] },
        paint: {
            'line-color': colour,
            'line-width': width,
            'line-blur': blur,
        },
    }));
    return [visits, ...trails];
}
