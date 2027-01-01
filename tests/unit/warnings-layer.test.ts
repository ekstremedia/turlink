// The warned areas on the live map (R52), with no WebGL: where they lie among the base map's layers, before and after the
// base map is swapped, what they carry, and which press is theirs.
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { warningsLayer } from '../../resources/js/map/warnings-layer';
import { fakeMap } from './fake-map';
import { outlines, shapes } from './warnings-support';

const OURS = ['warnings-fill', 'warnings-casing', 'warnings-edge', 'warnings-number'];
const BASE = ['road-service-casing', 'water-name', 'place-country'];
const WORDS = { flood: 'Flom', landslide: 'Jordskred' };

/** The avalanche regions of the made-up list, each with a level. */
const regions = (levels: Record<number, number> = {}) =>
    shapes().features.map(({ id, geometry }) => ({ id, level: levels[id] ?? -1, geometry }));
/** A flood or landslide area of one degree with its south-west corner at `[lon, 60]`. */
const area = (id: number, level: number, lon: number) => ({
    id,
    level,
    geometry: outlines([id, lon, 60]).features[0]!.geometry,
});

/** A map with a base map's layers in it, as `removeBase` and `installBase` of the live map put them: under ours. */
function setup() {
    const fake = fakeMap();
    const add = fake.map.addLayer as (layer: unknown, before?: string) => void;
    const install = () => {
        const first = fake.order[0];
        for (const id of BASE) add({ id, type: id.endsWith('name') ? 'symbol' : 'line', paint: {} }, first);
    };
    const remove = () => BASE.forEach((id) => fake.map.removeLayer(id));
    install();
    const pressed: Array<Array<[string, number]>> = [];
    const layer = warningsLayer(fake.map as never, WORDS, (hits) =>
        pressed.push(hits.map((hit) => [hit.source, hit.id])),
    );
    const levels = (source = 'warnings-areas') =>
        (fake.sources.get(source)!.data as { features: Array<{ properties: unknown }> }).features.map(
            (feature) => feature.properties,
        );
    /** A press at a place, on the canvas unless `target` is something that stands on the map. */
    const press = async (
        lng: number,
        lat: number,
        more: Record<string, unknown> = {},
        target: unknown = fake.canvas,
    ) => {
        fake.fire('click', { lngLat: { lng, lat }, originalEvent: { target }, defaultPrevented: false, ...more });
        await Promise.resolve();
    };
    return { fake, layer, pressed, levels, press, install, remove };
}

afterEach(() => void vi.useRealTimers());

describe('the warned areas', () => {
    it('carry each region’s level and sign, unknown and not assessed told apart', () => {
        const { layer, levels } = setup();
        layer.show('avalanche', regions({ 3003: 3, 3028: 0 }));
        expect(levels()).toEqual([
            { level: 0, sign: '–' },
            { level: 3, sign: '3' },
        ]);
        // A day with no forecast: every region is unknown.
        layer.show('avalanche', regions());
        expect(levels()).toEqual([
            { level: -1, sign: '?' },
            { level: -1, sign: '?' },
        ]);
    });

    it('tell a flood and a landslide apart by their word and their edge, not by colour alone', () => {
        const { fake, layer, levels } = setup();
        layer.show('flood', [area(1, 3, 10)]);
        layer.show('landslide', [area(2, 3, 10)]);
        layer.show('avalanche', regions());
        expect(levels('warnings-flood-areas')).toEqual([{ level: 3, sign: 'Flom 3' }]);
        expect(levels('warnings-landslide-areas')).toEqual([{ level: 3, sign: 'Jordskred 3' }]);
        const dash = (id: string) => fake.layers.get(id)!['line-dasharray'];
        expect(dash('warnings-flood-edge')).not.toEqual(dash('warnings-landslide-edge'));
        expect(dash('warnings-edge')).toBeUndefined();
    });

    it('have a line on both sides of the edge, whose dashes go with the edge’s at every zoom', () => {
        const { fake, layer } = setup();
        layer.show('flood', [area(1, 3, 10)]);
        layer.show('landslide', [area(2, 3, 10)]);
        layer.show('avalanche', regions());
        const sum = (lengths: number[]) => lengths.reduce((all, one) => all + one, 0);
        for (const stem of ['warnings', 'warnings-flood', 'warnings-landslide']) {
            const edge = fake.layers.get(`${stem}-edge`)!;
            const casing = fake.layers.get(`${stem}-casing`)!;
            const widths = (paint: typeof edge) => [4, 6].map((at) => (paint['line-width'] as number[])[at]!);
            const wider = widths(casing).map((width, at) => width / widths(edge)[at]!);
            expect(wider[0]).toBeGreaterThan(1.5);
            expect(wider[1]).toBeCloseTo(wider[0]!, 9);
            expect(casing['line-opacity']).toEqual(edge['line-opacity']);
            if (stem === 'warnings') continue;
            // A dash is told in widths of its own line: as long a repeat on the map.
            const repeat = (paint: typeof edge, width: number) => sum(paint['line-dasharray'] as number[]) * width;
            expect(repeat(casing, wider[0]!)).toBeCloseTo(repeat(edge, 1), 9);
        }
    });

    it('case the two darkest levels in white over the imagery, which is dark, and every level in ink on the map', () => {
        const ink = { '--warning-ink': 'ink', '--warning-paper': 'paper' } as Record<string, string>;
        vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: (name: string) => ink[name] ?? name }));
        try {
            const { fake, layer } = setup();
            layer.show('avalanche', regions());
            const casing = () => JSON.stringify(fake.layers.get('warnings-casing')!['line-color']);
            expect(casing()).toBe('"ink"');
            fake.map.addLayer({ id: 'imagery', type: 'raster', paint: {} } as never);
            fake.fire('styledata');
            expect(casing()).toBe('["match",["get","level"],1,"ink",2,"ink",3,"ink",4,"paper",5,"paper","ink"]');
            // One that comes while the imagery is the ground too.
            layer.show('flood', [area(1, 4, 10)]);
            expect(JSON.stringify(fake.layers.get('warnings-flood-casing')!['line-color'])).toBe(casing());
            fake.map.removeLayer('imagery');
            fake.fire('styledata');
            expect(casing()).toBe('"ink"');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('relabels existing warning signs without replacing layers or reviving a hidden hazard', () => {
        const { fake, layer, levels } = setup();
        layer.show('flood', [area(1, 3, 10)]);
        layer.show('avalanche', regions());
        const source = fake.sources.get('warnings-flood-areas');
        const avalanche = fake.sources.get('warnings-areas')!.data;
        layer.setLabels({ flood: 'Flood', landslide: 'Landslide' });
        expect(fake.sources.get('warnings-flood-areas')).toBe(source);
        expect(levels('warnings-flood-areas')).toEqual([{ level: 3, sign: 'Flood 3' }]);
        expect(fake.sources.get('warnings-areas')!.data).toBe(avalanche);
        expect(fake.sources.has('warnings-landslide-areas')).toBe(false);
        layer.show('landslide', [area(2, 2, 10)]);
        expect(levels('warnings-landslide-areas')).toEqual([{ level: 2, sign: 'Landslide 2' }]);
    });

    it('lie under the roads, with their signs over the names, again after the base map is changed', () => {
        const { fake, layer, install, remove } = setup();
        layer.show('landslide', [area(2, 2, 10)]);
        layer.show('avalanche', regions());
        layer.show('flood', [area(1, 2, 10)]);
        const ours = () => {
            const at = fake.order.indexOf('warnings-fill');
            expect(fake.order.slice(at, at + 9)).toEqual([
                'warnings-fill',
                'warnings-casing',
                'warnings-edge',
                'warnings-flood-fill',
                'warnings-flood-casing',
                'warnings-flood-edge',
                'warnings-landslide-fill',
                'warnings-landslide-casing',
                'warnings-landslide-edge',
            ]);
            expect(fake.order[at + 9]).toBe('road-service-casing');
            // What lies highest is placed first: a name gives way to a level, and not a level to a name.
            expect(fake.order.slice(at + 10, at + 16)).toEqual([
                'water-name',
                'place-country',
                'warnings-landslide-number',
                'warnings-flood-number',
                'warnings-number',
                'ground',
            ]);
        };
        ours();

        remove();
        install();
        // The new base map's layers came at the bottom, ours are out of place until the map says its style changed.
        fake.fire('styledata');
        ours();
    });

    it('are taken off when they are no longer wanted, each source after its fade', () => {
        vi.useFakeTimers();
        const { fake, layer } = setup();
        layer.show('avalanche', regions());
        layer.show('flood', [area(1, 2, 10)]);
        layer.show('avalanche', null);
        expect(fake.order).toEqual(expect.arrayContaining(OURS));
        vi.advanceTimersByTime(300);
        for (const id of OURS) expect(fake.order).not.toContain(id);
        expect(fake.sources.has('warnings-areas')).toBe(false);
        expect(fake.order).toContain('warnings-flood-fill');
        layer.dispose();
        expect(fake.order).not.toContain('warnings-flood-fill');
        expect(fake.listening()).toBe(0);
    });

    it('are as things are now again after a lost graphics context, and gone if they were taken away', () => {
        const { fake, layer, levels } = setup();
        layer.show('avalanche', regions({ 3003: 3 }));
        layer.show('flood', [area(1, 2, 10)]);
        // The style comes back as it stood when the context went.
        fake.state.lost = true;
        layer.show('avalanche', regions({ 3003: 2 }));
        layer.show('flood', null);
        layer.show('landslide', [area(2, 4, 10)]);
        fake.state.lost = false;
        fake.fire('style.load');
        expect(levels()).toContainEqual({ level: 2, sign: '2' });
        expect(levels('warnings-landslide-areas')).toEqual([{ level: 4, sign: 'Jordskred 4' }]);
        expect(fake.sources.has('warnings-flood-areas')).toBe(false);

        fake.state.lost = true;
        layer.show('avalanche', null);
        fake.state.lost = false;
        fake.fire('style.load');
        for (const id of OURS) expect(fake.order).not.toContain(id);
        expect(fake.sources.has('warnings-areas')).toBe(false);
    });

    it('stay when they are wanted again while they fade out', () => {
        vi.useFakeTimers();
        const { fake, layer, levels } = setup();
        layer.show('avalanche', regions({ 3003: 3 }));
        layer.show('avalanche', null);
        vi.advanceTimersByTime(50);
        layer.show('avalanche', regions({ 3003: 4 }));
        vi.advanceTimersByTime(1_000);
        expect(fake.order).toEqual(expect.arrayContaining(OURS));
        expect(levels()).toContainEqual({ level: 4, sign: '4' });
        expect(fake.layers.get('warnings-edge')!['line-opacity']).toBe(0.9);
    });

    it('answer a press with all that is warned under it, the most serious first, and no press taken over them', async () => {
        const { layer, pressed, press } = setup();
        layer.show('avalanche', regions({ 3003: 0 }));

        // A region with no level is opened where there is nothing else.
        await press(10.5, 60.5);
        await press(12.5, 60.5);
        // Outside every region.
        await press(8, 60.5);
        expect(pressed).toEqual([[['avalanche', 3003]], [['avalanche', 3028]]]);

        layer.show('flood', [area(1, 2, 10), area(3, 3, 10)]);
        layer.show('landslide', [area(2, 4, 10)]);
        await press(10.5, 60.5);
        expect(pressed.at(-1)).toEqual([
            ['landslide', 2],
            ['flood', 3],
            ['flood', 1],
        ]);

        // A track or a path said it was theirs; a marker or a popup stands where the press was.
        await press(10.5, 60.5, { defaultPrevented: true });
        await press(10.5, 60.5, {}, document.createElement('div'));
        expect(pressed).toHaveLength(3);

        for (const source of ['avalanche', 'flood', 'landslide'] as const) layer.show(source, null);
        await press(10.5, 60.5);
        expect(pressed).toHaveLength(3);
    });
});
