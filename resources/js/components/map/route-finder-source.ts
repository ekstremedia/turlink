/**
 * Where the finder's route views come from, on demand (`RouteHost.vue`): their code is a chunk of its own, with the route client
 * and the model, and it is no part of what `/kart` loads to start. Their texts are `/map/route-texts`, fetched the way
 * the share sheet's are. One object, shared by the host and the tests, which replace the field to make a fetch fail or
 * wait.
 *
 * Both are fetched ahead of the press: when the pointer or the focus comes to "Find routes", which a finger's pointer does as
 * it touches (`MapDock.vue`), or on a press on the map. The always-visible paths use the texts alone.
 */
import type { Component } from 'vue';
import type { I18n, Messages } from '../../i18n';
import { mayFetchAhead } from '../../record/ahead';
import { textsOnce } from './share-sheet-source';

/** The favourite rows and the extra texts for the three tabs come with the route views. */
export interface FavouritesGroup {
    view: Component;
    texts: Messages;
}

/** The same number appears on the collapsed list and on the way back to it. */
export function routeCount({ t, number }: I18n, count: number): string {
    return count === 1 ? t('routes.count_one') : t('routes.count', { count: number(count) });
}

/** Only the loaded finder has these labels. The map document keeps its own offline search prompt. */
export function finderLabels({ t }: I18n) {
    return {
        size: t('routes.panel_size'),
        favourites: t('routes.favourite.heading'),
        search: t('routes.favourite.search'),
        mine: t('routes.mine.search'),
    };
}

/** The public finder and the two views that can still be shown outside its tab. */
interface RouteViews {
    default: Component;
    Favourites: Component;
    Profile: Component;
}

export const routeFinderSource = {
    component: (): Promise<RouteViews> => import('../routes/RouteFinder.vue') as unknown as Promise<RouteViews>,
    /** The views' texts in the page's language; `fresh` drops a try that is still out. */
    texts: (path: I18n['path'], fresh = false): Promise<Messages> => textsOnce(path('/map/route-texts'), fresh),
};

/** A handler and an idle callback, so it takes nothing; a failure is the press's to tell. */
export function fetchRouteFinderAhead(path: I18n['path']): void {
    if (!mayFetchAhead()) return;
    routeFinderSource.component().catch(() => {});
    routeFinderSource.texts(path).catch(() => {});
}
