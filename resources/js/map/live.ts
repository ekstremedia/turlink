// The live map's entry: everything of `/kart` that needs MapLibre, reached by the page only through a dynamic
// `import('../map/live')` once the page is up. The landing page, `/rediger-kart` and the first paint of `/kart` never
// fetch this chunk (`tests/bundle/gpx.test.mjs` pins that). kart3d's map viewer is part of this chunk, not of the page.
export { nameMap } from './strings';
export { nameNear } from './near-name';
export { panStep, turnStep } from './steps';
export { fetchStyle, startLiveMap } from './live-map';
export type { BaseLayer, LiveMap } from './live-map';

// The publication preview shares the already split map and worker, even when opened from the admin queue.
export { AttributionControl, LngLatBounds, Map, Marker } from 'maplibre-gl';
export { registerProtocols, followContourWorkers, whenContours } from './protocols';
export { watchLostTiles } from './lost-tiles';
export { CONTOUR_SOURCE } from './contours';
export { installLiveContours, isLostTile, liveStyle, showDetails, terrainOf } from './live-style';

/** Start the compact preview credits closed, leaving both ends of a short route in view. */
export function compactPreviewCredits(host: HTMLElement) {
    host.querySelector<HTMLElement>('.maplibregl-compact-show .maplibregl-ctrl-attrib-button')?.click();
}
