/**
 * Where the finder's route views come from, on demand (`RouteHost.vue`): their code is a chunk of its own, with the route client
 * and the model, and it is no part of what `/kart` loads to start. Their texts are `/map/route-texts`, fetched the way
 * the share sheet's are. One object, shared by the host and the tests, which replace the field to make a fetch fail or
 * wait.
 *
 * Both are fetched ahead of the press: when the pointer or the focus comes to "Find routes", which a finger's pointer does as
 * it touches (`MapDock.vue`), and once the map has come to rest and the browser is idle (`MapCanvas.vue`).
 */
import type { Component } from 'vue';
import type { I18n, Messages } from '../../i18n';
import { mayFetchAhead } from '../../record/ahead';
import { textsOnce } from './share-sheet-source';

/** What the favourites' group of "Mine and shared" is drawn with, of the load that brought the route views. */
export interface FavouritesGroup {
    view: Component;
    texts: Messages;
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
