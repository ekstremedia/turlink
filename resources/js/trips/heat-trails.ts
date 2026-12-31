// The heatmap and its local hit index (R30). Keep the names and identifiers out of MapLibre's tiles.
// A group of identical walks costs one drawing and one hit test, however many times it was walked.
import type { Ghost, HeatTrail, Lines } from './api';

type Place = [number, number];

/** One source for all the lines, and the isolated visits. Parts never bridge a break or a cut. */
export interface HeatTrails {
    features: Array<{
        type: 'Feature';
        properties: { n: number };
        geometry: { type: 'LineString'; coordinates: Place[] } | { type: 'Point'; coordinates: Place };
    }>;
    lines: Lines;
    owners: string[];
    groups: Map<string, Ghost[]>;
}

/** Give the map the server's geometry and colours unchanged, at every zoom. */
export function heatTrails(trails: HeatTrail[]): HeatTrails {
    const result: HeatTrails = { features: [], lines: [], owners: [], groups: new Map() };
    for (const { walks, parts } of trails) {
        const first = walks[0]!.uuid;
        result.groups.set(first, walks);
        for (const { n, line } of parts) {
            result.features.push({
                type: 'Feature',
                properties: { n },
                geometry:
                    line.length === 1
                        ? { type: 'Point', coordinates: line[0]! }
                        : { type: 'LineString', coordinates: line },
            });
            result.lines.push(line);
            result.owners.push(first);
        }
    }
    return result;
}
