// The height of the ground at a place, read from TurLink's own terrain tiles: what a point of a drawn route gets as its height.
//
// The tiles are the ones the map already reads (the Terrarium-encoded terrain archive at `/tiles/`, `TERRAIN_MAXZOOM` the highest
// zoom) and that the contour lines and kart3d's 3D view are made from, so a lookup asks for no new host and no new file: a
// lookup is a tile, found through the same PMTiles reader as the map's, and decoded once. This file is the arithmetic and
// the cache; how a tile is fetched and its image decoded is given to it (`createHeightSource`), so it runs in a test on tiles
// made by hand, and `engine.ts` gives it the browser's.
//
// What is promised:
//   * one request per tile, however many points fall in it: a tile is kept (the last `CACHE_TILES`), a lookup that comes while
//     the tile is still on its way shares that request, and the number of tiles asked for is counted (`requests`);
//   * a height is the bilinear mix of the four pixels around the place, as the fixtures' own heights are made
//     (`tests/fixtures/terrain.mjs`), in whole decimetres;
//   * a place the archive has no tile for has NO height (`null`: unknown, never 0), and that is remembered. A tile that could
//     not be fetched or read is a different thing: the lookup REJECTS, so the page can say the height could not be read
//     (not that the terrain has none) and does not keep it as an answer; the next point asks again.
//
// Heights are read at the archive's highest zoom only, and the archive has that zoom for Norway alone: outside it a drawn point
// deliberately has no height (unknown, never a coarse guess), which the page says in words.

/** How many decoded tiles are kept. A 512-pixel tile is a megabyte as heights, and a route lies in a handful. */
export const CACHE_TILES = 16;

/** The highest latitude of the Web Mercator map: there are no tiles beyond it. */
const MAX_LATITUDE = 85.0511287798;

/** A tile's pixels as the browser's canvas gives them: RGBA, four bytes a pixel, row by row. */
export interface TerrainImage {
    width: number;
    height: number;
    data: ArrayLike<number>;
}

/**
 * Fetches and decodes the tile at `z/x/y`: its pixels, `null` when the archive has no such tile (a place with no terrain), and a
 * rejection when it could not be had (the network, a damaged file), which the lookup does not remember.
 */
export type FetchTile = (z: number, x: number, y: number) => Promise<TerrainImage | null>;

/** A tile as heights in metres, one per pixel. */
export interface HeightTile {
    size: number;
    heights: Float32Array;
}

/** The height in metres a Terrarium pixel says. */
export function decodeTerrarium(red: number, green: number, blue: number): number {
    return red * 256 + green + blue / 256 - 32768;
}

/** The fractional tile coordinates of a place at zoom `z`: the whole part names the tile, the rest is the place in it. */
export function lonLatToTile(lon: number, lat: number, z: number): { x: number; y: number } {
    const scale = 2 ** z;
    const radians = (Math.max(-MAX_LATITUDE, Math.min(MAX_LATITUDE, lat)) * Math.PI) / 180;
    return {
        x: ((lon + 180) / 360) * scale,
        y: ((1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2) * scale,
    };
}

/**
 * A square tile's height at pixel position (`u`, `v`), where a pixel's centre is half a pixel in: the mix of the four around it;
 * the edge's pixel beyond the edge.
 */
export function bilinear(tile: HeightTile, u: number, v: number): number {
    const { size, heights } = tile;
    const last = size - 1;
    const x = Math.min(last, Math.max(0, u - 0.5));
    const y = Math.min(last, Math.max(0, v - 0.5));
    const [x0, y0] = [Math.floor(x), Math.floor(y)];
    const [x1, y1] = [Math.min(last, x0 + 1), Math.min(last, y0 + 1)];
    const [fx, fy] = [x - x0, y - y0];
    const top = heights[y0 * size + x0]! * (1 - fx) + heights[y0 * size + x1]! * fx;
    const bottom = heights[y1 * size + x0]! * (1 - fx) + heights[y1 * size + x1]! * fx;
    return top * (1 - fy) + bottom * fy;
}

/** The heights of a decoded image, or null for one that is not a square tile of pixels. */
function heightTile(image: TerrainImage): HeightTile | null {
    const { width, height, data } = image;
    if (!(width > 0) || width !== height || data.length < width * height * 4) return null;
    const heights = new Float32Array(width * height);
    for (let i = 0; i < heights.length; i++)
        heights[i] = decodeTerrarium(data[i * 4]!, data[i * 4 + 1]!, data[i * 4 + 2]!);
    return { size: width, heights };
}

/** What a lookup of heights is: the page asks for the height at a place and gets it, or null. */
export interface HeightSource {
    /**
     * The ground's height in metres (to a decimetre) at a place, or `null` when the terrain has none there (no tile in the
     * archive, or not a place). Rejects when the tile could not be had (the network, a damaged file): that is not "no height".
     */
    heightAt(lon: number, lat: number): Promise<number | null>;
    /** How many tiles have been asked for (not how many were found): the cost of the lookups so far, in requests. */
    readonly requests: number;
}

/**
 * A height source over `fetchTile`, reading at `zoom`: the archive's highest (about 10 m a pixel in Norway). It is given, not
 * a number of its own: the engine passes the map's `TERRAIN_MAXZOOM` (which a test checks against the fixture's header),
 * and a test of the real tiles passes the header's.
 */
export function createHeightSource(fetchTile: FetchTile, zoom: number, capacity = CACHE_TILES): HeightSource {
    // The tiles asked for, oldest first (a Map keeps the order it was filled in): a lookup that finds one moves it last.
    const tiles = new Map<string, Promise<HeightTile | null>>();
    let requests = 0;

    function tileAt(x: number, y: number): Promise<HeightTile | null> {
        const key = `${x}/${y}`;
        const kept = tiles.get(key);
        if (kept) {
            tiles.delete(key);
            tiles.set(key, kept);
            return kept;
        }
        requests++;
        const made = fetchTile(zoom, x, y).then((image) => (image ? heightTile(image) : null));
        // A failure is nobody's answer to keep: the next point asks again.
        made.catch(() => tiles.delete(key));
        tiles.set(key, made);
        if (tiles.size > capacity) tiles.delete(tiles.keys().next().value!);
        return made;
    }

    return {
        get requests() {
            return requests;
        },
        async heightAt(lon, lat) {
            if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lat) > MAX_LATITUDE || Math.abs(lon) > 180) {
                return null;
            }
            const { x, y } = lonLatToTile(lon, lat, zoom);
            const last = 2 ** zoom - 1;
            const [column, row] = [Math.min(last, Math.floor(x)), Math.min(last, Math.floor(y))];
            const tile = await tileAt(column, row);
            if (!tile) return null;
            const height = bilinear(tile, (x - column) * tile.size, (y - row) * tile.size);
            return Number.isFinite(height) ? Math.round(height * 10) / 10 : null;
        },
    };
}
