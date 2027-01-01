// The name on the map that is nearest to a place, for the words about the map (WCAG 1.1.1): where its middle is
// (`MapAbout.vue`) and where somebody who is followed walks. It reads what the map has drawn and asks nobody anything.
import type { Map } from 'maplibre-gl';
import { metresApart } from '../trips/drawn';

/** The layers with names that stand for a place, in either style: not those of a road or a river, which are long. */
const NAMES = ['place-small', 'place-town', 'place-region', 'peak', 'poi', 'water-name'];

/** A place that has moved less than this, in metres, is told in the same words. */
export const TOLD_ANEW_M = 100;

/** The name nearest to `at`, of those that can be read on the map now, and how far off it is. `null` off the map's edge. */
export function nameNear(map: Map, at: readonly [number, number]): { name: string; awayM: number } | null {
    const { clientWidth, clientHeight } = map.getContainer();
    const here = map.project([...at]);
    if (here.x < 0 || here.y < 0 || here.x > clientWidth || here.y > clientHeight) return null;
    const layers = NAMES.filter((id) => map.getLayer(id));
    let [name, nearest] = ['', null as [number, number] | null];
    let least = Infinity;
    for (const { geometry, properties } of layers.length ? map.queryRenderedFeatures({ layers }) : []) {
        if (geometry.type !== 'Point' || !properties.name) continue;
        const place = geometry.coordinates as [number, number];
        const { x, y } = map.project(place);
        const away = Math.hypot(x - here.x, y - here.y);
        if (away < least) [name, nearest, least] = [String(properties.name), place, away];
    }
    return nearest && { name, awayM: metresApart(at, nearest) };
}
