/**
 * Where the weather on the map comes from, on demand (`WeatherHost.vue`): the chip and, once it is about to be pressed, the
 * forecast panel. Each is code of its own (the chip's with everything that asks, `resources/js/weather/`, so that a site with the
 * weather off, and a map zoomed out, never download it) with texts of its own (`handlers/map_texts.rs`: the map's document
 * carries none). One object, shared by the host and the tests. The literal import specifiers are
 * what give each a chunk of its own.
 */
import type { Component } from 'vue';
import { shareSheetSource } from './share-sheet-source';

/** Below this zoom there is no "here": no weather is fetched or shown. */
export const MIN_ZOOM = 8;

export const weatherSource = {
    chip: (): Promise<{ default: Component }> => import('./WeatherChip.vue') as Promise<{ default: Component }>,
    box: (): Promise<{ default: Component }> => import('./WeatherBox.vue') as Promise<{ default: Component }>,
    texts: (url: string) => shareSheetSource.texts(url),
};
