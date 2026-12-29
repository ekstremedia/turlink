/**
 * Where the warnings on the map come from, on demand (`WarningsHost.vue`): the layer with everything that asks and its texts
 * (`handlers/map_texts.rs`), and, on the first opened warning, the sheet. Each is code of its own, so that a site with the
 * warnings off, and a person who has not switched the layer on, never download it. One object, shared by the components and the
 * tests. The literal import specifiers are what give each a chunk of its own.
 */
import type { Component } from 'vue';
import { shareSheetSource } from './share-sheet-source';

export const warningsSource = {
    map: (): Promise<{ default: Component }> => import('./WarningsOnMap.vue') as Promise<{ default: Component }>,
    sheet: (): Promise<{ default: Component }> => import('./WarningSheet.vue') as Promise<{ default: Component }>,
    texts: (url: string) => shareSheetSource.texts(url),
};
