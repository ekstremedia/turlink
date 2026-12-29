// Ground heights for a public route's details, loaded on the title press. Only the drawn public line is sampled.
import { TERRAIN_MAXZOOM } from '../map/style';
import { createHeightSource, lonLatToTile, type FetchTile } from '../map/terrain-heights';
import type { Lines } from '../trips/api';
import { metresApart } from '../trips/drawn';

type Point = Lines[number][number];

/** A small graph needs at most 129 heights including the ends. A decoded tile costs about 1 MiB. */
const MAX_INTERVALS = 128;
const MAX_TILES = 8;
const PARALLEL_TILES = 2;

/** Equal distances along the drawn path, including each end even when the line repeats a vertex. */
function samples(line: Point[], returns: boolean): Point[] {
    const distances = new Float64Array(line.length);
    for (let i = 1; i < line.length; i++) {
        const a = line[i - 1]!;
        const b = line[i]!;
        if (Math.abs(a[0] - b[0]) > 180) return [];
        distances[i] = distances[i - 1]! + metresApart(a, b);
    }
    const length = distances[line.length - 1]!;
    if (!Number.isFinite(length) || length <= 0) return [];

    // About three terrain pixels per interval on shorter paths. The way back shares the same budget.
    const intervals = Math.min(returns ? MAX_INTERVALS / 2 : MAX_INTERVALS, Math.ceil(length / 30));
    const points: Point[] = [line[0]!];
    let end = 1;
    for (let i = 1; i < intervals; i++) {
        const at = (length * i) / intervals;
        while (distances[end]! < at) end++;
        const start = distances[end - 1]!;
        const share = (at - start) / (distances[end]! - start);
        const [lon, lat] = line[end - 1]!;
        const [x, y] = line[end]!;
        points.push([lon + (x - lon) * share, lat + (y - lat) * share]);
    }
    points.push(line.at(-1)!);
    return points;
}

/** Group the samples before the first request, so an over-budget path costs no terrain reads. */
function tilesOf(points: Point[]): number[][] {
    const tiles = new Map<string, number[]>();
    for (const [i, point] of points.entries()) {
        const { x, y } = lonLatToTile(...point, TERRAIN_MAXZOOM);
        const key = `${Math.floor(x)}/${Math.floor(y)}`;
        const indexes = tiles.get(key);
        if (indexes) indexes.push(i);
        else tiles.set(key, [i]);
        if (tiles.size > MAX_TILES) return [];
    }
    return [...tiles.values()];
}

/** Estimated metres on one continuous public path. Discard the entire graph if a height is missing or the sheet closes. */
export async function terrainProfile(
    segments: Lines,
    returns: boolean,
    cancelled: () => boolean,
    fetchTile: FetchTile,
): Promise<number[]> {
    const line = segments[0];
    if (cancelled() || segments.length !== 1 || !line || line.length < 2) return [];
    const points = samples(line, returns);
    const tiles = tilesOf(points);
    if (!tiles.length) return [];

    try {
        const source = createHeightSource(fetchTile, TERRAIN_MAXZOOM);
        const heights: number[] = [];
        for (let at = 0; at < tiles.length; at += PARALLEL_TILES) {
            // The height source shares one request and decode among every sample of a tile.
            const indexes = tiles.slice(at, at + PARALLEL_TILES).flat();
            const batch = await Promise.all(indexes.map((i) => source.heightAt(...points[i]!)));
            if (cancelled()) return [];
            for (const [i, height] of batch.entries()) {
                if (height === null) return [];
                heights[indexes[i]!] = height;
            }
        }
        return returns ? heights.concat(heights.slice(0, -1).reverse()) : heights;
    } catch {
        // Missing or unreadable terrain leaves the other route details usable offline.
        return [];
    }
}
