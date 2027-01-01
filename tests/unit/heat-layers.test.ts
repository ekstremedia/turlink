// The heatmap distinguishes the number of visits by colour, leaving the real stroke thin at every count.
import { validateStyleMin } from '@maplibre/maplibre-gl-style-spec';
import { describe, expect, it } from 'vite-plus/test';
import { HEAT_EDGE, HEAT_LAYERS, HEAT_SOURCE, heatLayers } from '../../resources/js/map/heat-layers';
import { layerFade } from '../../resources/js/map/layer-fade';
import { fakeMap } from './fake-map';

const colours = ['#0f2f9c', '#3c37c0', '#7138c4', '#a83ab0', '#d23a80', '#e84850', '#f4552a', '#fbfdf8'] as const;

describe('the heatmap style', () => {
    it('uses the same seven colours for dots and lines with the busiest on top', () => {
        const layers = heatLayers(colours);
        expect(layers.map((layer) => layer.id)).toEqual(['heat-visits', HEAT_EDGE, 'heat-cells']);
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
        for (const layer of layers.filter(({ id }) => id !== HEAT_EDGE)) {
            expect(['circle', 'line']).toContain(layer.type);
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
                expect(layer.paint?.['line-color']).toEqual(ramp);
                expect(layer.paint?.['line-blur']).toBeUndefined();
                expect(layer.paint?.['line-width']).toEqual(['interpolate', ['linear'], ['zoom'], 6, 1.1, 16, 2.4]);
            }
        }
    });

    it('has a light rim under the lines over the photographs alone', () => {
        const [, rim, tracks] = heatLayers(colours, true);
        expect(rim!.layout!.visibility).toBe('visible');
        expect(heatLayers(colours)[1]!.layout!.visibility).toBe('none');
        expect(rim!.paint).toMatchObject({ 'line-color': colours[7] });
        expect(rim!.filter).toEqual(tracks!.filter);
    });

    it('fades all layers together, with MapLibre expressions valid at every zoom', () => {
        const { map, layers } = fakeMap();
        const specs = heatLayers(colours);
        for (const layer of specs) map.addLayer({ ...layer, paint: { ...layer.paint } });
        const fade = layerFade(map as never, HEAT_LAYERS);
        const strength = () =>
            specs.map(({ id, type }) => layers.get(id)![type === 'circle' ? 'circle-opacity' : 'line-layer-opacity']);
        fade.dress();
        expect(strength()).toEqual([0, 0, 0]);
        fade.show(true, () => {});
        expect(strength()).toEqual([1, 1, 1]);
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
