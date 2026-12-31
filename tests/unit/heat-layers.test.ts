// The heatmap draws repeated walks under the live map's other lines, and an isolated visit survives at every zoom.
import { validateStyleMin } from '@maplibre/maplibre-gl-style-spec';
import { describe, expect, it } from 'vite-plus/test';
import { HEAT_LAYERS, HEAT_SOURCE, heatLayers, heatStrength } from '../../resources/js/map/heat-layers';
import { layerFade } from '../../resources/js/map/layer-fade';
import { fakeMap } from './fake-map';

const colours = ['#ffaa00', '#ff5511', '#990022', '#ffffff', '#522047'] as const;

describe('the heatmap style', () => {
    it('uses the same trip counts for the dot and the thin rounded lines, busiest on top', () => {
        const layers = heatLayers(colours);
        expect(layers.map((layer) => layer.id)).toEqual(['heat-visits', 'heat-edge', 'heat-cells']);
        expect(HEAT_LAYERS).toEqual(layers.map((layer) => layer.id));
        const ramp = ['interpolate', ['linear'], ['get', 'n'], 1, colours[0], 4, colours[1], 12, colours[2]];
        for (const layer of layers) {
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
                if (layer.id === HEAT_SOURCE) expect(layer.paint?.['line-color']).toEqual(ramp);
                expect(layer.paint?.['line-width']).toEqual([
                    'interpolate',
                    ['linear'],
                    ['zoom'],
                    6,
                    expect.any(Number),
                    16,
                    layer.id === HEAT_SOURCE ? 2.4 : 4,
                ]);
            }
        }
    });

    it('fades the points and lines together, restoring each zoom curve in a valid MapLibre style', () => {
        const { map, layers } = fakeMap();
        const specs = heatLayers(colours);
        for (const layer of specs) map.addLayer({ ...layer, paint: { ...layer.paint } });
        const fade = layerFade(map as never, HEAT_LAYERS, { full: heatStrength });
        const strength = () =>
            specs.map(({ id, type }) => layers.get(id)![type === 'circle' ? 'circle-opacity' : 'line-layer-opacity']);
        fade.dress();
        expect(strength()).toEqual([0, 0, 0]);
        fade.show(true, () => {});
        expect(strength()).toEqual(HEAT_LAYERS.map(heatStrength));
        expect(
            validateStyleMin({
                version: 8,
                sources: { [HEAT_SOURCE]: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } } },
                layers: specs.map((layer) => ({ ...layer, paint: layers.get(layer.id) })),
            }),
        ).toEqual([]);
        fade.show(false, () => {});
        expect(strength()).toEqual([0, 0, 0]);
        fade.stop();
    });
});
