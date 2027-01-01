// What one press of a button for moving the map does (`components/map/MapPad.vue`), on the map screen and on a trip's map alike.
// `about` goes with the camera's events, where each map reads whose move it was.
import type { Map as MapLibreMap } from 'maplibre-gl';
import { MAX_PITCH } from './view-link';
import { reducedMotion } from '../motion';

/** The part of MapLibre's map the steps need: a test gives them a fake. */
export type StepMap = Pick<MapLibreMap, 'panBy' | 'easeTo' | 'getBearing' | 'getContainer'>;

/** How long a step takes, in ms: nothing for a visitor who asked for no motion. */
const stepTime = () => ({ duration: reducedMotion() ? 0 : 300 });

/** Looks a third of the map's shorter side further right (`x` 1) or left (-1), and down (`y` 1) or up (-1). */
export function panStep(map: StepMap, x: number, y: number, about: object) {
    const { clientWidth, clientHeight } = map.getContainer();
    const step = Math.min(clientWidth, clientHeight) / 3;
    map.panBy([x * step, y * step], stepTime(), about);
}

/** Turns the map to the next whole eighth with the clock (1) or against it (-1), or puts north up (0). */
export function turnStep(map: StepMap, step: 1 | 0 | -1, about: object) {
    // A press before the last one has come to rest counts from where the map is by then.
    const bearing = step && Math.round(map.getBearing() / 45 + step * 0.9) * 45;
    map.easeTo({ bearing, ...stepTime() }, about);
}

/** One press tilts the 3D map by ten degrees, stopping at either limit. */
export function tiltStep(map: Pick<MapLibreMap, 'getPitch' | 'easeTo'>, step: 1 | -1, about: object) {
    const pitch = Math.max(0, Math.min(MAX_PITCH, map.getPitch() + step * 10));
    map.easeTo({ pitch, ...stepTime() }, about);
}
