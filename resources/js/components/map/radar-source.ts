/**
 * Where the radar on the map comes from, on demand (`RadarHost.vue`): the layer and its strip with everything that asks
 * (`resources/js/radar/`), and their texts (`handlers/map_texts.rs`). Code of its own, so that a site with the radar off, and a
 * person who never looks at it, do not download it. One object, shared by the host and the tests. The literal import specifier is
 * what gives it a chunk of its own.
 */
import type { Component } from 'vue';
import { shareSheetSource } from './share-sheet-source';

export const radarSource = {
    map: (): Promise<{ default: Component }> => import('./RadarOnMap.vue') as Promise<{ default: Component }>,
    texts: (url: string) => shareSheetSource.texts(url),
};
