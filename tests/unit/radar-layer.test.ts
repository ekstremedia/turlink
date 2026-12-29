// The radar on the live map (R54), with no WebGL: where it lies among the base map's layers and the warned areas, before and after
// the base map is swapped, how it comes and goes, and what a lost graphics context leaves.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { radarLayer } from '../../resources/js/map/radar-layer';
import { warningsLayer } from '../../resources/js/map/warnings-layer';
import { PANE_MS } from '../../resources/js/motion';
import { fakeMap } from './fake-map';
import { shapes } from './warnings-support';

const CORNERS = [
    [5, 62],
    [9, 62],
    [9, 59],
    [5, 59],
] as Parameters<ReturnType<typeof radarLayer>['show']>[1];

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function setup(base = ['landuse', 'contour-minor', 'road-service-casing', 'water-name']) {
    const fake = fakeMap();
    const add = fake.map.addLayer as (layer: unknown, before?: string) => void;
    /** As the live map swaps a base map: the new one is put over ours. */
    const install = (ids: string[]) => {
        for (const id of ids) add({ id, type: 'line', paint: {} });
    };
    const swap = (from: string[], to: string[]) => {
        for (const id of from) fake.map.removeLayer(id);
        install(to);
    };
    install(base);
    const layer = radarLayer(fake.map as never);
    const canvas = document.createElement('canvas');
    const show = () => layer.show(canvas, CORNERS);
    const shown = () => (fake.sources.get('radar') as unknown as { shown: unknown[] } | undefined)?.shown;
    /** The opacity far out and close in. */
    const opacity = () =>
        (fake.layers.get('radar')!['raster-opacity'] as number[]).filter((_, at) => [4, 6].includes(at));
    return { fake, layer, canvas, show, shown, opacity, swap, base };
}
/** The layer right over ours. */
const over = (order: string[]) => order[order.indexOf('radar') + 1];

describe('the radar on the map', () => {
    it('lies on the ground and under the contours, and is lighter as the map comes close', () => {
        const { fake, show, shown, canvas, opacity } = setup();
        show();
        expect(over(fake.order)).toBe('contour-minor');
        expect(shown()).toEqual([{ image: canvas, coordinates: CORNERS }]);
        expect(opacity()).toEqual([1, 0.6]);
        expect(fake.specs.get('radar')).toMatchObject({
            paint: { 'raster-resampling': 'nearest', 'raster-fade-duration': 0 },
        });
        show();
        expect(shown()).toHaveLength(2);
    });

    it('lies over the photographs and under the tracks when the map is changed to Satellite', () => {
        const { fake, show, swap, base } = setup();
        show();
        swap(base, ['imagery', 'track', 'water-name']);
        fake.fire('styledata');
        const at = (id: string) => fake.order.indexOf(id);
        expect(at('radar')).toBeGreaterThan(at('imagery'));
        expect(over(fake.order)).toBe('track');
    });

    it('lies under the warned areas, and neither moves the other for ever', () => {
        const { fake, show } = setup();
        const warnings = warningsLayer(fake.map as never, { flood: '', landslide: '' }, () => {});
        show();
        warnings.show(
            'avalanche',
            shapes().features.map(({ id, geometry }) => ({ id, level: 2, geometry })),
        );
        const moves = vi.spyOn(fake.map, 'moveLayer');
        for (let i = 0; i < 4; i++) fake.fire('styledata');
        expect(over(fake.order)).toBe('warnings-fill');
        expect(over(fake.order.filter((id) => !id.startsWith('warnings-')))).toBe('contour-minor');
        moves.mockClear();
        fake.fire('styledata');
        fake.fire('idle');
        expect(moves).not.toHaveBeenCalled();
    });

    it('fades out before it is taken off, and turns round when it is wanted again', () => {
        const { fake, layer, show, opacity } = setup();
        show();
        layer.hide();
        expect(opacity()).toEqual([0, 0]);
        vi.advanceTimersByTime(PANE_MS - 1);
        show();
        expect(opacity()).toEqual([1, 0.6]);
        vi.advanceTimersByTime(PANE_MS);
        expect(fake.order).toContain('radar');
        layer.hide();
        vi.advanceTimersByTime(PANE_MS);
        expect(fake.order).not.toContain('radar');
        expect(fake.sources.has('radar')).toBe(false);
    });

    it('waits for the base map, and is drawn anew after a lost graphics context', () => {
        const fake = fakeMap({ installed: false });
        const layer = radarLayer(fake.map as never);
        const canvas = document.createElement('canvas');
        layer.show(canvas, CORNERS);
        expect(fake.sources.has('radar')).toBe(false);
        fake.ring();
        fake.fire('idle');
        expect(fake.sources.has('radar')).toBe(true);
        fake.state.lost = true;
        layer.show(canvas, CORNERS);
        fake.state.lost = false;
        // The style is back as it stood, with a source whose image is gone.
        const before = fake.sources.get('radar');
        fake.fire('style.load');
        expect(fake.sources.get('radar')).not.toBe(before);
        expect((fake.sources.get('radar') as unknown as { shown: unknown[] }).shown).toHaveLength(1);
        layer.dispose();
        expect(fake.sources.has('radar')).toBe(false);
        expect(fake.listening()).toBe(0);
    });
});
