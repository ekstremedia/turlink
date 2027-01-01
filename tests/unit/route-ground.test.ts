// What the finder asks about while its panel covers the map (`routes/ground.ts`).
import { describe, expect, it } from 'vite-plus/test';
import type { MapView } from '../../resources/js/map/view';
import { EDGE_PX, searchGround } from '../../resources/js/routes/ground';
import type { Box } from '../../resources/js/trips/geometry';

const WIDE: Box = { west: 10, south: 59, east: 10.4, north: 59.2 };
const SLIVER: Box = { west: 10, south: 59.1, east: 10.4, north: 59.11 };

/** A map of which the layout leaves `height` px, with the panel's own word for what it has covered. */
function screen(height: number, before: Box | null = null) {
    const terrain = { clientHeight: height };
    const camera = { zoom: 12, lat: 59.1, lon: 10.2, bearing: 0, pitch: 0, mode: '2d' as const };
    const view = {
        box: WIDE as Box | null,
        staging: false,
        camera: () => ({ ...camera }),
        live: () => ({ map: { getContainer: () => ({ closest: () => terrain }) } }),
    };
    const at = { list: true };
    const ground = searchGround(
        view as unknown as MapView,
        () => at.list,
        () => before,
    );
    /** The layout gives the map another height, and the map comes to rest with what is left of its ground. */
    const resize = (to: number, box: Box) => {
        [view.staging, terrain.clientHeight] = [true, to];
        ground.settled();
        [view.staging, view.box] = [false, box];
        ground.settled();
    };
    ground.settled();
    return { ground, view, camera, at, resize };
}

describe('the ground of the list', () => {
    it('is what the map shows while there is enough of it', () => {
        const { ground, resize } = screen(400);
        expect(ground.now()).toEqual(WIDE);
        resize(EDGE_PX, SLIVER);
        expect(ground.now()).toEqual(SLIVER);
    });

    it('stays when the panel leaves only an edge of the map, and follows the map again after it', () => {
        const { ground, resize } = screen(400);
        resize(8, SLIVER);
        expect(ground.covered()).toBe(true);
        expect(ground.now()).toEqual(WIDE);
        resize(400, { ...WIDE, east: 11 });
        expect(ground.now()).toEqual({ ...WIDE, east: 11 });
    });

    it('goes along when the map is moved under the panel', () => {
        const { ground, camera, resize } = screen(400);
        resize(8, SLIVER);
        camera.zoom -= 1;
        camera.lon += 1;
        ground.settled();
        const box = ground.now()!;
        expect(box.west).toBeCloseTo(10.8);
        expect(box.east).toBeCloseTo(11.6);
        expect(box.north - box.south).toBeCloseTo(0.4);
    });

    it('is what the panel has covered when the map never was larger', () => {
        const { ground } = screen(63, { ...WIDE, south: 58.9 });
        expect(ground.now()).toEqual({ ...WIDE, south: 58.9 });
    });

    it('is not taken from a route that is open', () => {
        const { ground, view, at, resize } = screen(400);
        at.list = false;
        view.box = SLIVER;
        ground.settled();
        resize(8, SLIVER);
        expect(ground.now()).toEqual(WIDE);
    });

    it('is nothing while there is no map', () => {
        const { ground, view } = screen(400);
        view.box = null;
        expect(ground.now()).toBeNull();
    });
});
