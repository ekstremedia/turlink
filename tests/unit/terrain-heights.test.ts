// The height lookup of a drawn route, on tiles made by hand: the Terrarium decoding, the interpolation between pixels,
// the tile that is not there (unknown, never zero), the tile that cannot be fetched (a rejection, tried again), and what a lookup costs
// in requests. `tests/terrain_heights.test.mjs` runs the same code on the real fixture tiles.
import { describe, expect, it, vi } from 'vite-plus/test';
import { TERRAIN_MAXZOOM } from '../../resources/js/map/style';
import {
    CACHE_TILES,
    bilinear,
    createHeightSource as create,
    decodeTerrarium,
    lonLatToTile,
    type FetchTile,
    type TerrainImage,
} from '../../resources/js/map/terrain-heights';

/** A source at the zoom the page reads at (the map's `TERRAIN_MAXZOOM`), unless a test says another. */
const createHeightSource = (fetchTile: FetchTile, zoom = TERRAIN_MAXZOOM, capacity?: number) =>
    create(fetchTile, zoom, capacity);

/** A 2 by 2 tile whose four pixels are the heights given, written the way Terrarium writes them. */
function tileOf(heights: [number, number, number, number], size = 2): TerrainImage {
    const data = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < size * size; i++) {
        const encoded = heights[i % 4]! + 32768;
        data[i * 4] = Math.floor(encoded / 256);
        data[i * 4 + 1] = Math.floor(encoded % 256);
        data[i * 4 + 2] = Math.round((encoded - Math.floor(encoded)) * 256);
        data[i * 4 + 3] = 255;
    }
    return { width: size, height: size, data };
}

describe('decodeTerrarium', () => {
    it('reads metres from red, green and blue: 256 per red, 1 per green, 1/256 per blue, less 32768', () => {
        expect(decodeTerrarium(128, 0, 0)).toBe(0);
        expect(decodeTerrarium(132, 100, 0)).toBe(1124);
        expect(decodeTerrarium(132, 100, 128)).toBe(1124.5);
        expect(decodeTerrarium(0, 0, 0)).toBe(-32768);
    });
});

describe('lonLatToTile', () => {
    it('is the Web Mercator tile: the whole world is one tile at zoom 0, with its middle at the equator and the date line opposite', () => {
        expect(lonLatToTile(0, 0, 0)).toEqual({ x: 0.5, y: 0.5 });
        expect(lonLatToTile(-180, 0, 1)).toEqual({ x: 0, y: 1 });
        expect(lonLatToTile(180, 0, 1).x).toBe(2);
    });

    it('puts Jotunheimen in tile 2148/1154 at zoom 12: (8.8 + 180) / 360 of 4096 columns across, and the Mercator row for 61.5 degrees north', () => {
        const { x, y } = lonLatToTile(8.8, 61.5, 12);
        expect([Math.floor(x), Math.floor(y)]).toEqual([2148, 1154]);
        expect(x).toBeCloseTo((188.8 / 360) * 4096, 9);
    });

    it("keeps a place beyond the map's poles on the map instead of returning NaN", () => {
        expect(Number.isFinite(lonLatToTile(0, 90, 5).y)).toBe(true);
    });
});

describe('bilinear', () => {
    const tile = { size: 2, heights: Float32Array.of(0, 100, 200, 300) };

    it("is a pixel's own height at its centre (half a pixel in)", () => {
        expect(bilinear(tile, 0.5, 0.5)).toBe(0);
        expect(bilinear(tile, 1.5, 0.5)).toBe(100);
        expect(bilinear(tile, 0.5, 1.5)).toBe(200);
        expect(bilinear(tile, 1.5, 1.5)).toBe(300);
    });

    it('mixes the four around a place, each by how near it is', () => {
        expect(bilinear(tile, 1, 1)).toBe(150);
        expect(bilinear(tile, 1, 0.5)).toBe(50);
        expect(bilinear(tile, 0.75, 0.75)).toBe(75);
    });

    it("takes the edge pixel beyond the edge: a place at the corner has that corner's height", () => {
        expect(bilinear(tile, 0, 0)).toBe(0);
        expect(bilinear(tile, 2, 2)).toBe(300);
    });
});

describe('createHeightSource', () => {
    const jotunheimen = { lon: 8.8, lat: 61.5 };

    it('gives the height of the ground at a place, to a decimetre', async () => {
        const source = createHeightSource(async () => tileOf([1000, 1000, 1000, 1000]));

        expect(await source.heightAt(jotunheimen.lon, jotunheimen.lat)).toBe(1000);
    });

    it('interpolates between pixels: the same height on a tile that rises to the east gives different heights east and west', async () => {
        const size = 512;
        const data = new Uint8ClampedArray(size * size * 4);
        for (let row = 0; row < size; row++) {
            for (let column = 0; column < size; column++) {
                const encoded = 32768 + 1000 + column; // 1 m per pixel eastward
                const at = (row * size + column) * 4;
                data[at] = Math.floor(encoded / 256);
                data[at + 1] = encoded % 256;
                data[at + 2] = 0;
            }
        }
        const source = createHeightSource(async () => ({ width: size, height: size, data }));
        const x = lonLatToTile(jotunheimen.lon, jotunheimen.lat, 12).x;
        const column = (x - Math.floor(x)) * size;
        // The height at a place is the column's own, less the half pixel a pixel's height is measured at its middle.
        expect(await source.heightAt(jotunheimen.lon, jotunheimen.lat)).toBeCloseTo(1000 + column - 0.5, 1);
    });

    it('asks for a tile once, however many places fall in it, and counts only the tiles it asks for', async () => {
        const fetchTile = vi.fn(async () => tileOf([5, 5, 5, 5]));
        const source = createHeightSource(fetchTile);

        for (let i = 0; i < 50; i++) await source.heightAt(8.8 + i * 1e-5, 61.5);

        expect(fetchTile).toHaveBeenCalledTimes(1);
        expect(fetchTile).toHaveBeenCalledWith(12, 2148, 1154);
        expect(source.requests).toBe(1);
    });

    it('shares one request between lookups that come while the tile is still on its way', async () => {
        let deliver: (image: TerrainImage) => void = () => {};
        const fetchTile = vi.fn(() => new Promise<TerrainImage | null>((resolve) => (deliver = resolve)));
        const source = createHeightSource(fetchTile);

        const lookups = Promise.all([0, 1, 2].map((i) => source.heightAt(8.8 + i * 1e-5, 61.5)));
        deliver(tileOf([7, 7, 7, 7]));

        expect(await lookups).toEqual([7, 7, 7]);
        expect(fetchTile).toHaveBeenCalledTimes(1);
    });

    it('has no height where the archive has no tile, and remembers that it has not', async () => {
        const fetchTile = vi.fn(async () => null);
        const source = createHeightSource(fetchTile);

        expect(await source.heightAt(10.75, 59.91)).toBeNull();
        expect(await source.heightAt(10.7501, 59.91)).toBeNull();

        expect(fetchTile).toHaveBeenCalledTimes(1);
    });

    it('rejects, and does not remember it, for a tile that could not be had: that is not "no height", and the next place asks again', async () => {
        const fetchTile = vi
            .fn<() => Promise<TerrainImage | null>>()
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValue(tileOf([42, 42, 42, 42]));
        const source = createHeightSource(fetchTile);

        await expect(source.heightAt(8.8, 61.5)).rejects.toThrow('offline');
        expect(await source.heightAt(8.8, 61.5)).toBe(42);
        expect(fetchTile).toHaveBeenCalledTimes(2);
    });

    it('reads at the zoom it is given, not a number of its own', () => {
        const zooms: number[] = [];
        const fetchTile: FetchTile = async (z) => {
            zooms.push(z);
            return null;
        };
        void create(fetchTile, 9).heightAt(8.8, 61.5);
        void create(fetchTile, 11).heightAt(8.8, 61.5);
        expect(zooms).toEqual([9, 11]);
    });

    it('has no height for an image that is not a square tile of pixels, never a number made of nothing', async () => {
        const source = createHeightSource(async () => ({ width: 2, height: 1, data: new Uint8ClampedArray(8) }));

        expect(await source.heightAt(8.8, 61.5)).toBeNull();
    });

    it('has no height for a place that is not one', async () => {
        const fetchTile = vi.fn(async () => tileOf([1, 1, 1, 1]));
        const source = createHeightSource(fetchTile);

        for (const [lon, lat] of [
            [Number.NaN, 61],
            [8, Number.POSITIVE_INFINITY],
            [200, 61],
            [8, 89],
        ] as const) {
            expect(await source.heightAt(lon, lat)).toBeNull();
        }
        expect(fetchTile).not.toHaveBeenCalled();
    });

    it('keeps the last few tiles and lets the oldest go: a long route does not hold every tile it crossed', async () => {
        const fetchTile = vi.fn(async () => tileOf([3, 3, 3, 3]));
        const source = createHeightSource(fetchTile);
        // One tile at zoom 12 is about 0.088 degrees of longitude wide: step a whole tile at a time.
        const lonOf = (i: number) => 8.8 + i * 0.09;
        for (let i = 0; i <= CACHE_TILES; i++) await source.heightAt(lonOf(i), 61.5);
        expect(fetchTile).toHaveBeenCalledTimes(CACHE_TILES + 1);

        await source.heightAt(lonOf(CACHE_TILES), 61.5); // the newest is kept
        expect(fetchTile).toHaveBeenCalledTimes(CACHE_TILES + 1);
        await source.heightAt(lonOf(0), 61.5); // the oldest was let go
        expect(fetchTile).toHaveBeenCalledTimes(CACHE_TILES + 2);
    });
});
