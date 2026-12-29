/**
 * Where the map's trimmer comes from, on demand (`TrimHost.vue`): its code (a chunk of its own, with the strip, the map layers
 * and the save: only a trip that is cut needs them) and its texts (`/map/trim-texts`, as `share-sheet-source.ts` has the share
 * sheet's). One object, shared by the host and the tests, which replace a field to make a fetch fail or wait.
 */
import type { Component } from 'vue';
import { shareSheetSource } from './share-sheet-source';

export const trimSource = {
    component: (): Promise<{ default: Component }> => import('./TrimPanel.vue') as Promise<{ default: Component }>,
    texts: shareSheetSource.texts,
};
