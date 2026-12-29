// The heatmap (R30) is a grid of trip counts. Draw the occupied cells as trails, keeping isolated
// visits and gaps. These are the paths suggested by adjacent cells, never a reconstruction of a track.
import type { HeatCells } from './api';
import { latOf, PLANE_M, planeY } from './geometry';

type Place = [number, number];

/** A GeoJSON source for the heat lines and the circles marking isolated visits. */
export interface HeatTrails {
    type: 'FeatureCollection';
    features: Array<{
        type: 'Feature';
        properties: { n: number };
        geometry: { type: 'LineString'; coordinates: Place[] } | { type: 'Point'; coordinates: Place };
    }>;
}

/** A column stride larger than the 801,501 rows of the finest grid, so adjacent rows never wrap. */
const ROWS = 2 ** 20;
/** Eight neighbours going round from east. The opposite direction is four places away. */
const STEPS = [ROWS, ROWS + 1, 1, 1 - ROWS, -ROWS, -ROWS - 1, -1, ROWS - 1];

/**
 * One bit for each neighbour. There are only 256 patterns, so decide their topology once.
 * A diagonal is a link only if neither adjoining side already leads there.
 */
const patterns = Array.from({ length: 256 }, (_, mask) => {
    const filled = (d: number) => (mask & (1 << (d & 7))) !== 0;
    let links = 0;
    let degree = 0;
    let groups = 0;
    let count = 0;
    let wide = false;
    for (let d = 0; d < 8; d++) {
        if (!filled(d)) continue;
        count++;
        if (!filled(d - 1)) groups++;
        if (d % 2 === 0 && filled(d + 1) && filled(d + 2)) wide = true;
        if (d % 2 === 1 && (filled(d - 1) || filled(d + 1))) continue;
        links |= 1 << d;
        degree++;
    }
    return { wide, removable: groups === 1 && count >= 2, links, degree };
});

/** Remove only widening cells from full 2×2 blocks, and only while their neighbours remain connected. */
function thin(masks: Uint8Array, neighbours: Int32Array, keys: number[], counts: number[]) {
    const candidates = [];
    for (let i = 0; i < masks.length; i++) if (patterns[masks[i]!]!.wide) candidates.push(i);
    candidates.sort((a, b) => counts[a]! - counts[b]! || keys[a]! - keys[b]!);
    // A neighbour sharing an edge must stay. A diagonal could drift too far during smoothing.
    const keep = new Uint8Array(masks.length);
    for (const i of candidates) {
        const mask = masks[i]!;
        if (keep[i] || !patterns[mask]!.removable) continue;
        let best = -1;
        for (let d = 0; d < 8; d += 2) {
            if (!(mask & (1 << d))) continue;
            const j = neighbours[8 * i + d]!;
            if (best < 0 || counts[j]! > counts[best]! || (counts[j] === counts[best] && keep[j])) best = j;
        }
        if (best < 0 || counts[best]! < counts[i]!) continue;
        keep[best] = 1;
        for (let d = 0; d < 8; d++) {
            if (mask & (1 << d)) masks[neighbours[8 * i + d]!]! &= ~(1 << (d ^ 4));
        }
        masks[i] = 0;
        keys[i] = -1;
    }
    return keep;
}

/** Soften stair steps toward busy neighbours without moving an end, fork or vertex outside its cell. */
function smooth(masks: Uint8Array, neighbours: Int32Array, centres: Place[], counts: number[], keep: Uint8Array) {
    const within = (value: number, middle: number) => Math.min(middle + 0.5, Math.max(middle - 0.5, value));
    let places = centres;
    for (let round = 0; round < 3; round++) {
        places = centres.map(([cx, cy], i): Place => {
            const mask = masks[i]!;
            if (keep[i] || patterns[mask]!.degree !== 2) return places[i]!;
            let weight = counts[i]!;
            let x = places[i]![0] * weight;
            let y = places[i]![1] * weight;
            for (let d = 0; d < 8; d++) {
                if (!(mask & (1 << d))) continue;
                const j = neighbours[8 * i + d]!;
                x += places[j]![0] * counts[j]!;
                y += places[j]![1] * counts[j]!;
                weight += counts[j]!;
            }
            return [within(x / weight, cx), within(y / weight, cy)];
        });
    }
    return places;
}

/** Colour changes in doublings up to the hottest stop. Ignore a single missed cell in a busy stretch. */
function warmth(run: number[], i: number, counts: number[]) {
    let n = counts[run[i]!]!;
    if (run.length === 2) n = Math.max(n, counts[run[1]!]!);
    else if (n !== counts[run[i - 1]!] || n !== counts[run[i + 1]!]) {
        const near = run
            .slice(Math.max(0, i - 2), i + 3)
            .map((j) => counts[j]!)
            .sort((a, b) => a - b);
        n = near[near.length >> 1]!;
    }
    return n >= 12 ? 12 : 2 ** Math.floor(Math.log2(Math.max(1, n)));
}

/** Draw one line between forks, preserving both ends and rounding only the bends. */
function strand(run: number[], places: Place[], counts: number[], project: (at: Place) => Place, result: HeatTrails) {
    let n = warmth(run, 0, counts);
    let coordinates = [project(places[run[0]!]!)];
    const draw = () =>
        result.features.push({ type: 'Feature', properties: { n }, geometry: { type: 'LineString', coordinates } });
    for (let i = 1; i < run.length - 1; i++) {
        const a = places[run[i - 1]!]!;
        const b = places[run[i]!]!;
        const c = places[run[i + 1]!]!;
        const next = warmth(run, i, counts);
        if (next !== n) {
            const cut = project(b);
            coordinates.push(cut);
            draw();
            coordinates = [cut];
            n = next;
        } else if ((b[0] - a[0]) * (c[1] - b[1]) !== (c[0] - b[0]) * (b[1] - a[1])) {
            // Chaikin corner cutting. A straight stretch needs only its endpoints, even for 20,000 cells.
            coordinates.push(project([0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]));
            coordinates.push(project([0.25 * c[0] + 0.75 * b[0], 0.25 * c[1] + 0.75 * b[1]]));
        }
    }
    coordinates.push(project(places[run.at(-1)!]!));
    draw();
}

/** Convert the server's rounded Web Mercator cell centres and counts into the map's heat overlay. */
export function heatTrails({ cellM, lon, lat, n }: HeatCells): HeatTrails {
    const result: HeatTrails = { type: 'FeatureCollection', features: [] };
    const grid = new Map<number, number>();
    const centres: Place[] = [];
    const keys = lon.map((east, i) => {
        const x = Math.floor(((east / 360 + 0.5) * PLANE_M) / cellM);
        const y = Math.floor((planeY(lat[i]!) + PLANE_M / 2) / cellM);
        centres.push([x, y]);
        const key = x * ROWS + y;
        grid.set(key, i);
        return key;
    });
    // Find each pair once. The eight slots also let us remove the reverse edge in constant time.
    const masks = new Uint8Array(keys.length);
    const neighbours = new Int32Array(8 * keys.length);
    for (let i = 0; i < keys.length; i++) {
        for (let d = 0; d < 4; d++) {
            const j = grid.get(keys[i]! + STEPS[d]!);
            if (j === undefined) continue;
            masks[i]! |= 1 << d;
            masks[j]! |= 1 << (d + 4);
            neighbours[8 * i + d] = j;
            neighbours[8 * j + d + 4] = i;
        }
    }
    const keep = thin(masks, neighbours, keys, n);
    const places = smooth(masks, neighbours, centres, n, keep);
    const project = ([x, y]: Place): Place => [
        ((x + 0.5) * cellM * 360) / PLANE_M - 180,
        latOf((y + 0.5) * cellM - PLANE_M / 2),
    ];
    const left = masks.map((mask) => patterns[mask]!.links);
    // Start at forks and ends. A second pass picks up rings, which have neither.
    function follow(i: number) {
        while (left[i]) {
            const run = [i];
            let here = i;
            let choices = left[i]!;
            while (choices) {
                const d = 31 - Math.clz32(choices);
                left[here]! &= ~(1 << d);
                here = neighbours[8 * here + d]!;
                left[here]! &= ~(1 << (d ^ 4));
                run.push(here);
                // At a four-way crossing continue straight. Dense blocks become rows, not thousands of tiny edges.
                const degree = patterns[masks[here]!]!.degree;
                choices = degree === 2 ? left[here]! : degree === 4 ? left[here]! & (1 << d) : 0;
            }
            strand(run, places, n, project, result);
        }
    }
    for (let i = 0; i < keys.length; i++) {
        if (keys[i] === -1) continue;
        const degree = patterns[masks[i]!]!.degree;
        if (!degree)
            result.features.push({
                type: 'Feature',
                properties: { n: n[i]! },
                geometry: { type: 'Point', coordinates: project(places[i]!) },
            });
        else if (degree !== 2 && degree !== 4) follow(i);
    }
    for (let i = 0; i < keys.length; i++) if (left[i]) follow(i);
    return result;
}
