// What we draw on the live map comes and goes with a fade (R43 of docs/map-screen.md): My tracks, the trip in review, the
// followed route and the heat. It is the layers' strength that moves. Their source has its data before they come,
// and is emptied after they went.
import type { ExpressionSpecification, Map as MapLibreMap } from 'maplibre-gl';
import { reducedMotion } from '../motion';
import { FADE_MS } from './pointing';

/**
 * The strength of a whole layer, which may differ by the zoom: where lines cross, or a line and its own
 * turn, it is not twice as strong.
 */
type Strength = number | ExpressionSpecification;
type ByLayer = (layer: string) => Strength;

/** How long a fade takes; nothing for who wants no motion. */
export const fadeMs = () => (reducedMotion() ? 0 : FADE_MS);

/** Takes `layers`, those that are on the map, to the strength `value`. */
export function fadeTo(map: MapLibreMap, layers: readonly string[], value: Strength | ByLayer) {
    for (const layer of layers) {
        const spec = map.getLayer(layer);
        if (!spec) continue;
        const properties =
            spec.type === 'background'
                ? (['background-opacity'] as const)
                : spec.type === 'circle'
                  ? (['circle-opacity', 'circle-stroke-opacity'] as const)
                  : (['line-layer-opacity'] as const);
        for (const property of properties) {
            map.setPaintProperty(layer, `${property}-transition`, { duration: fadeMs(), delay: 0 });
            map.setPaintProperty(layer, property, typeof value === 'function' ? value(layer) : value);
        }
    }
}

/** The coming and going of `layers`, with `full` for the strength of each while they are there. */
export function layerFade(
    map: MapLibreMap,
    layers: readonly string[],
    { there = false, full = () => 1 }: { there?: boolean; full?: ByLayer } = {},
) {
    /** What empties the source once they have faded out, and when. */
    let going: { put: () => void; at: ReturnType<typeof setTimeout> } | undefined;
    const stop = () => {
        clearTimeout(going?.at);
        going = undefined;
    };
    /** Clear the source once, whether the fade ends naturally or access to the data ends first. */
    const cut = () => {
        const put = going?.put;
        stop();
        put?.();
    };
    /** The strength they are to have: said anew to a style that is made again, and when `full` has changed. */
    const dress = () => fadeTo(map, layers, there ? full : 0);
    return {
        dress,
        there: () => there,
        /** `put` gives the map what is drawn, or nothing: before it comes, and after it went. */
        show(on: boolean, put: () => void) {
            stop();
            const turned = on !== there;
            there = on;
            if (turned) dress();
            const delay = turned && !on ? fadeMs() : 0;
            if (delay) going = { put, at: setTimeout(cut, delay) };
            else put();
        },
        cut,
        stop,
    };
}
