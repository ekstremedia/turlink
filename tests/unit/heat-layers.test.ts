// The heatmap distinguishes the number of visits by colour, leaving the real stroke thin at every count.
import { validateStyleMin } from '@maplibre/maplibre-gl-style-spec';
import { describe, expect, it } from 'vite-plus/test';
import { HEAT_LAYERS, HEAT_SOURCE, heatLayers, heatStrength } from '../../resources/js/map/heat-layers';
import { layerFade } from '../../resources/js/map/layer-fade';
import { fakeMap } from './fake-map';

const colours = [
    '#7139ac',
    '#b026c9',
    '#d61fa8',
    '#f0246e',
    '#f5333f',
    '#fa4b1e',
    '#ff7d00',
    '#fbfdf8',
    '#f6f9f1',
] as const;

describe('the heatmap style', () => {
    it('uses the same seven colours for dots and lines with the busiest on top', () => {
        const layers = heatLayers(colours);
        expect(layers.map((layer) => layer.id)).toEqual([
            'heat-veil',
            'heat-visits',
            'heat-glow',
            'heat-inner',
            'heat-edge',
            'heat-cells',
        ]);
        expect(HEAT_LAYERS).toEqual(layers.map((layer) => layer.id));
        const ramp = [
            'interpolate',
            ['linear'],
            ['get', 'n'],
            1,
            colours[0],
            2,
            colours[1],
            3,
            colours[2],
            4,
            colours[3],
            6,
            colours[4],
            8,
            colours[5],
            12,
            colours[6],
        ];
        for (const layer of layers) {
            if (layer.type === 'background') {
                expect(layer.paint?.['background-color']).toBe(colours[8]);
                continue;
            }
            expect(layer.source).toBe(HEAT_SOURCE);
            if (layer.type === 'circle') {
                expect(layer.filter).toEqual(['==', ['geometry-type'], 'Point']);
                expect(layer.paint?.['circle-color']).toEqual(ramp);
            } else {
                expect(layer.filter).toEqual(['==', ['geometry-type'], 'LineString']);
                expect(layer.layout).toMatchObject({
                    'line-cap': 'round',
                    'line-join': 'round',
                    'line-sort-key': ['get', 'n'],
                });
                expect(layer.paint?.['line-color']).toEqual(layer.id === 'heat-edge' ? colours[7] : ramp);
                if (layer.id === HEAT_SOURCE)
                    expect(layer.paint?.['line-width']).toEqual(['interpolate', ['linear'], ['zoom'], 6, 1.1, 16, 2.4]);
            }
        }
    });

    it('dims other lines on a selection and leaves photography clear', () => {
        expect(heatStrength('heat-veil', false, true)).toBe(0);
        expect(heatStrength('heat-veil', true, false)).toBe(0.42);
        for (const id of HEAT_LAYERS.slice(1)) expect(heatStrength(id, true)).toBeLessThan(heatStrength(id));
    });

    it('fades all layers together, with MapLibre expressions valid at every zoom', () => {
        const { map, layers } = fakeMap();
        const specs = heatLayers(colours);
        for (const layer of specs) map.addLayer({ ...layer, paint: { ...layer.paint } });
        const fade = layerFade(map as never, HEAT_LAYERS, { full: heatStrength });
        const strength = () =>
            specs.map(
                ({ id, type }) =>
                    layers.get(id)![
                        type === 'background'
                            ? 'background-opacity'
                            : type === 'circle'
                              ? 'circle-opacity'
                              : 'line-layer-opacity'
                    ],
            );
        fade.dress();
        expect(strength()).toEqual([0, 0, 0, 0, 0, 0]);
        fade.show(true, () => {});
        expect(strength()).toEqual([0.42, 1, 0.15, 0.2, 0.85, 1]);
        expect(
            validateStyleMin({
                version: 8,
                sources: { [HEAT_SOURCE]: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } } },
                layers: specs.map((layer) => ({ ...layer, paint: layers.get(layer.id) })),
            }),
        ).toEqual([]);
        fade.show(false, () => {});
        expect(strength()).toEqual([0, 0, 0, 0, 0, 0]);
        fade.stop();
    });
});
